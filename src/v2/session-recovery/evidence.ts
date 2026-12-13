import { isDeepStrictEqual as equal } from 'node:util';
import { settleOwnedLaunch, type LaunchDependencies } from '../execution-ownership/coordinator.ts';
import { matchesExecution, validLaunchIntent, type LaunchIntent } from '../launch-intent.ts';
import type { AgentEvent, Execution } from '../lifecycle.ts';
import type { Checkpoint, LaunchReceipt } from '../model.ts';
import { checkpointShape } from '../observations.ts';
import type { AttemptRelease, AuditEvent } from '../ports.ts';
import type { ProcessIdentity, SupervisorJournal } from '../supervisor/ports.ts';
import type { WorkerSupervisor } from '../supervisor/supervisor.ts';

export type History = Readonly<{ deps: LaunchDependencies; journal: SupervisorJournal }>;
export type RecoveryServices = History & Readonly<{
  supervisor: Pick<WorkerSupervisor, 'recover' | 'ingest' | 'replay'>;
}>;

type Channel = Readonly<{ intent: LaunchIntent; process: ProcessIdentity }>;
/** Trusted parent archive, scoped to the actual producer. Never give this interface to the Agent.
 * Reads have a bounded deadline at the transport. Missing/ambiguous records return null. */
export interface RecoveryFeed {
  launch?(channel: Channel): Promise<Channel & { receipt: LaunchReceipt } | null>;
  event?(channel: Channel, sequence: number): Promise<Channel & { event: AgentEvent } | null>;
  seal?(channel: Channel, id: Checkpoint['id']): Promise<Channel & { checkpoint: Checkpoint } | null>;
}

export async function readBound({ deps, journal }: History, intent: LaunchIntent) {
  const prior = await deps.store.readAttempt(intent);
  if (!prior || !equal(prior.intent, intent) || !equal(prior.execution.launchIntent, intent)
    || !matchesExecution(intent, prior.execution)
    || deps.repositoryIdFor(prior.execution.task.projectId) !== intent.repositoryId
    || !equal(journal.read(intent)?.intent, intent)) return null;
  const gate = deps.gate.launchState(intent);
  if (!gate.ok) return null;
  const { owner, cleared, run } = gate.value;
  if (cleared ? !equal(cleared.intent, intent) : owner.engine !== 'v2' || owner.epoch !== intent.ownerEpoch
    || !run || run.id !== intent.gateRunId || run.gateOnly || run.intent && !equal(run.intent, intent)) return null;
  return prior;
}

export function acceptedSeal(e: Execution) {
  const outcome = e.attempt.completion?.outcome;
  const last = e.journal?.commands.at(-1);
  if (e.reservation.status === 'released' && !e.evidenceConflict && outcome?.kind === 'candidate'
    && last?.kind === 'settle' && checkpointShape(last.checkpoint)
    && last.checkpoint.id === outcome.checkpointId && e.task.checkpointId === outcome.checkpointId
    && last.checkpoint.attemptId === e.attempt.id) return last.checkpoint;
}

/** A released Task alone cannot prove that the two retained histories are from the same restore. */
export function confirmed({ deps, journal }: History, prior: AttemptRelease) {
  const { execution: e, intent } = prior;
  const state = deps.gate.launchState(intent);
  const record = journal.read(intent);
  if (prior.gateRelease !== 'confirmed' || e.reservation.status !== 'released' || e.evidenceConflict
    || !state.ok || !equal(state.value.cleared?.intent, intent)
    || !record?.terminal || !equal(record.terminal, e.exitEvidence) || journal.pending(intent).length) return false;
  if (record.terminal.kind === 'exit_confirmed' && (!state.value.cleared?.launchPermitted
    || record.decision?.kind !== 'spent' || !record.decision.process || !e.attempt.completion || !e.attempt.effectiveRoute
    || !e.launchReports?.length || e.events?.length !== e.attempt.lastSequence)) return false;
  const history = journal.history(intent);
  const events = new Set<number>();
  let start = false, exit = false, sealed = false;
  for (const { report, checkpoint } of history) {
    if (report.kind === 'started') {
      if (!e.launchReports?.some(value => equal(value, report))) return false;
      start = true;
    } else if ('sequence' in report) {
      if (!equal(e.events?.[report.sequence - 1], report)) return false;
      events.add(report.sequence);
      if (checkpoint) {
        if (report.kind !== 'complete' || !equal(acceptedSeal(e), checkpoint)) return false;
        sealed = true;
      }
    } else {
      if (!equal(report, e.exitEvidence)) return false;
      exit = true;
    }
  }
  return exit && (record.terminal.kind === 'never_started_confirmed' || start)
    && events.size === e.attempt.lastSequence && (e.attempt.completion?.outcome.kind !== 'candidate' || sealed);
}

function matchesChannel(expected: Channel, value: Channel | null) {
  return !!value && equal(value.intent, expected.intent) && equal(value.process, expected.process);
}

// Ask only for the first missing cursor. Local pending reports take precedence.
// The independent exit is never accepted from this channel.
async function fillOne(services: RecoveryServices, prior: AttemptRelease, source: RecoveryFeed, audit: AuditEvent) {
  const { supervisor, journal } = services;
  const { intent, execution: e } = prior;
  const record = journal.read(intent);
  const decision = record?.decision;
  if (decision?.kind !== 'spent' || !decision.process || !e.launchClaimed || e.evidenceConflict
    || e.reservation.status === 'released') return false;
  const channel = { intent, process: decision.process };
  const { attempt } = e;
  const cursor = attempt.lastSequence + 1;
  const pending = journal.pending(intent);
  if (!attempt.effectiveRoute) {
    if (!source.launch || pending.some(({ report }) => report.kind === 'started')) return false;
    const result = structuredClone(await source.launch(structuredClone(channel)));
    if (!result || !matchesChannel(channel, result)) return false;
    const r = result.receipt;
    if (r.kind !== 'started' || !equal(r.launchIntent, intent) || r.attemptId !== intent.attemptId
      || r.reservationId !== intent.reservationId || r.fence !== intent.fence
      || r.workerId !== intent.workerId || r.ownerEpoch !== intent.ownerEpoch) return false;
    await supervisor.ingest(intent, [r], audit);
  } else if (!attempt.completion) {
    const sequences = pending.flatMap(({ report }) => 'sequence' in report ? [report.sequence] : []);
    if (!source.event || sequences.includes(cursor) || !record?.terminal && !sequences.some(seq => seq > cursor)) return false;
    const result = structuredClone(await source.event(structuredClone(channel), cursor));
    if (!result || !matchesChannel(channel, result)) return false;
    const event = result.event;
    if (event.attemptId !== intent.attemptId || event.sequence !== cursor || event.version !== 1
      || !['session', 'progress', 'quota', 'complete'].includes(event.kind)) return false;
    await supervisor.ingest(intent, [event], audit);
  } else {
    const outcome = attempt.completion.outcome;
    const completion = e.events?.[attempt.completion.sequence - 1];
    if (!source.seal || !record?.terminal || outcome.kind !== 'candidate' || completion?.kind !== 'complete'
      || pending.some(item => item.checkpoint)) return false;
    const result = structuredClone(await source.seal(structuredClone(channel), outcome.checkpointId));
    if (!result || !matchesChannel(channel, result)) return false;
    const cp = result.checkpoint;
    if (!checkpointShape(cp) || cp.id !== outcome.checkpointId || cp.attemptId !== intent.attemptId
      || !equal(cp.scope, attempt.spec.scope) || !equal(cp.worktree, intent.worktree)
      || cp.diff.base !== attempt.spec.diff.base || !cp.diff.head || !cp.diff.digest) return false;
    await supervisor.ingest(intent, [completion], audit, cp);
  }
  return true;
}

export type Reconciliation =
  | { kind: 'hold'; reason: 'binding' | 'conflict' | 'unresolved' | 'unavailable' }
  | { kind: 'settled'; attemptRevision: number };

/** Bounded evidence repair only. No start, stop, ownership transfer or Task command. */
export async function reconcileSession(
  services: RecoveryServices, intent: LaunchIntent, audit: AuditEvent, feed: RecoveryFeed = {},
): Promise<Reconciliation> {
  try {
    intent = structuredClone(intent);
    audit = structuredClone(audit);
    if (!validLaunchIntent(intent)) return { kind: 'hold', reason: 'binding' };
    const { deps, supervisor } = services;
    const read = () => deps.withAdmission(intent.repositoryId, () => readBound(services, intent));
    if (!await read()) return { kind: 'hold', reason: 'binding' };
    await supervisor.recover(intent, audit);
    // A replay may consume only one event in a reversed suffix. Never spin on a rejected receipt.
    for (let step = 0; step < 16; ++step) {
      const prior = await read();
      if (!prior) return { kind: 'hold', reason: 'binding' };
      if (prior.execution.evidenceConflict) return { kind: 'hold', reason: 'conflict' };
      if (prior.execution.reservation.status === 'released') {
        if (prior.gateRelease !== 'confirmed' && !(await settleOwnedLaunch(deps, intent, audit)).ok) break;
        await supervisor.replay(intent, audit);
        return await deps.withAdmission(intent.repositoryId, async (): Promise<Reconciliation> => {
          const final = await readBound(services, intent);
          return final && confirmed(services, final) && !await deps.store.launchBlocked(intent)
            ? { kind: 'settled', attemptRevision: final.revision } : { kind: 'hold', reason: 'unresolved' };
        });
      }
      if (!await fillOne(services, prior, feed, audit)) await supervisor.replay(intent, audit);
      if ((await read())?.revision === prior.revision) break;
    }
    return { kind: 'hold', reason: 'unresolved' };
  } catch {
    // Lost writes and unavailable transports require reread, not a synthesized receipt or retry start.
    return { kind: 'hold', reason: 'unavailable' };
  }
}
