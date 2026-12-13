import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { sameLaunchIntent } from '../launch-intent.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { markRunning, recordAgentEvent, settleExecution } from '../lifecycle.ts';
import type { Execution } from '../lifecycle.ts';
import { isTimestamp } from '../authority.ts';
import { checkpointShape } from '../observations.ts';
import { reconcileOwnedLaunch } from '../execution-ownership/coordinator.ts';
import type { LaunchDependencies, ReconciliationEvidence } from '../execution-ownership/coordinator.ts';
import type { OwnershipChecks } from '../execution-ownership/gate.ts';
import type { AttemptRelease, AuditEvent } from '../ports.ts';
import type { Delivery, SupervisorJournal } from './ports.ts';

// The reducer may retain an earlier, unsuccessful seal attempt. Only the release
// command proves which artifact was accepted (the same rule as advanceTask).
function acceptedSeal(execution: Execution) {
  const outcome = execution.attempt.completion?.outcome;
  const release = execution.journal?.commands.at(-1);
  if (execution.reservation.status !== 'released' || outcome?.kind !== 'candidate'
    || release?.kind !== 'settle' || !checkpointShape(release.checkpoint)
    || release.checkpoint.id !== outcome.checkpointId || execution.task.checkpointId !== outcome.checkpointId
    || release.checkpoint.attemptId !== execution.attempt.id) return;
  return release.checkpoint;
}

function sealMatches(item: Delivery, execution: Execution) {
  return item.checkpoint === undefined || item.report.kind === 'complete' && item.report.outcome.kind === 'candidate'
    && item.checkpoint.id === item.report.outcome.checkpointId && isDeepStrictEqual(item.checkpoint, acceptedSeal(execution));
}

// Delivery IDs and observation timestamps identify retries, not Domain evidence.
// Compare the exact payload to the validated immutable Attempt projection.
function allApplied({ intent, execution }: AttemptRelease, pending: readonly Delivery[]) {
  const { events = [], attempt } = execution;
  if (!isDeepStrictEqual(execution.launchIntent, intent) || events.length !== attempt.lastSequence
    || events.some((event, index) => event.sequence !== index + 1 || event.attemptId !== intent.attemptId)
    || attempt.completion?.outcome.kind === 'candidate' && !acceptedSeal(execution)) return false;
  return pending.every(item => {
    const { report } = item;
    if (!isTimestamp(item.observedAt) || report.attemptId !== intent.attemptId || !sealMatches(item, execution)) return false;
    switch (report.kind) {
      case 'started':
        return isDeepStrictEqual(report.launchIntent, intent)
          && execution.launchReports?.some(receipt => isDeepStrictEqual(receipt, report));
      case 'exit_confirmed':
      case 'never_started_confirmed':
        return isDeepStrictEqual(report.launchIntent, intent)
          && execution.exitReports?.some(receipt => isDeepStrictEqual(receipt, report));
      // Reuse the pure reducer's duplicate check. Even an exact event is
      // not replayable with a backwards observation clock (including quota).
      case 'complete':
        return settleExecution(execution, report, null, item.observedAt, item.checkpoint) === execution;
      case 'progress':
      case 'quota':
      case 'session':
        return recordAgentEvent(execution, report, item.observedAt) === execution;
      default: return false;
    }
  });
}

/** Compose with independent inventory and fencing checks for BOTH engines. Never upgrade unknown evidence. */
export function supervisorChecks(base: OwnershipChecks, journal: SupervisorJournal): OwnershipChecks {
  return {
    approvedActor: (id, transfer) => base.approvedActor(id, transfer),
    withV2Settlement(release, source, clear) {
      const { intent, execution } = release;
      // transaction() creates missing rows. A missing journal is not evidence.
      if (!journal.read(intent)) throw new Error('journal_missing');
      // No journal mutation or await here. Exclude even other SQLite writers until
      // the ledger has committed its receipt. Confirmation/ACK remain separate.
      return journal.transaction(intent, ({ current }) => {
        const pending = journal.pending(intent);
        const applied = !!current.terminal && isDeepStrictEqual(current.intent, intent)
          && isDeepStrictEqual(current.terminal, execution.exitEvidence)
          && execution.reservation.status === 'released' && !execution.evidenceConflict
          && !journal.unresolved(intent.repositoryId).some(other => !isDeepStrictEqual(other, intent))
          && allApplied(release, pending);
        if (applied) {
          // Before entering the ledger transaction, verify the entire immutable
          // envelope even for processed IDs. Both payloads could be in the Domain
          // under different IDs. receive is idempotent and never implies an ACK.
          const inbox = inboxFor(source);
          for (const item of pending) inbox?.receive({ id: item.id, intent, evidence: evidence(item) });
        }
        return clear((repo, state) => {
          const independent = base.observe(repo, state);
          return applied ? { ...independent, settledRunId: intent.gateRunId }
            : { ...independent, processes: 'unknown', settledRunId: undefined };
        });
      });
    },
    observe(repo, state, cancellation) {
      const evidence = base.observe(repo, state, cancellation);
      const unresolved = journal.unresolved(repo);
      const run = state.run;
      if (unresolved.some(intent => intent.gateRunId !== run?.id)) return { ...evidence, processes: 'unknown' };
      const intent = run?.intent ?? (run && journal.byRun(repo, run.id)?.intent);
      if (cancellation && !isDeepStrictEqual(intent, cancellation)) {
        return { ...evidence, processes: 'unknown', settledRunId: undefined };
      }
      if (!intent) return evidence;
      const record = journal.read(intent);
      if (!record) return run?.phase === 'released' ? { ...evidence, settledRunId: undefined } : evidence;
      const pending = journal.pending(intent);
      // The Gate checks an unbound cancellation inside Domain delivery, before its journal ACK.
      const cancelOnly = !run?.intent && record.terminal?.kind === 'never_started_confirmed'
        && pending.every(item => isDeepStrictEqual(item.report, record.terminal));
      if (!record.terminal || pending.length && !cancelOnly) {
        return { ...evidence, processes: 'unknown', settledRunId: undefined };
      }
      return { ...evidence, settledRunId: run?.id };
    },
  };
}

function evidence({ report, observedAt, checkpoint }: Delivery): ReconciliationEvidence {
  const empty = { observedAt, ...(checkpoint && { checkpoint }), launch: null, exit: null, completion: null };
  switch (report.kind) {
    case 'started': return { ...empty, launch: report };
    case 'exit_confirmed':
    case 'never_started_confirmed': return { ...empty, exit: report };
    case 'complete': return { ...empty, completion: report };
    case 'session':
    case 'quota':
    case 'progress': return { ...empty, events: [report] };
    default: throw new Error('invalid_report');
  }
}

// Only the direct acknowledgement path projects running. Recovery never restores a launch right.
async function live(deps: LaunchDependencies, journal: SupervisorJournal, intent: LaunchIntent,
  item: Delivery, audit: AuditEvent, direct: boolean) {
  const { report } = item;
  if (report.kind === 'complete' || 'reservationId' in report && report.kind !== 'started') return false;
  return deps.withAdmission(intent.repositoryId, async () => {
    const state = deps.gate.launchState(intent);
    const snapshot = await deps.store.read(intent.taskId);
    if (!state.ok || state.value.run?.phase !== 'released' || !state.value.run.intent
      || !sameLaunchIntent(state.value.run.intent, intent) || !snapshot?.execution.launchIntent
      || !sameLaunchIntent(snapshot.execution.launchIntent, intent)
      || deps.repositoryIdFor(snapshot.execution.task.projectId) !== intent.repositoryId) return false;
    const status = snapshot.execution.reservation.status;
    if (status === 'active' && report.kind === 'started') {
      return !!snapshot.execution.launchReports?.some(previous => isDeepStrictEqual(previous, report));
    }
    if (report.kind === 'started') {
      const decision = journal.read(intent)?.decision;
      if (!direct || decision?.kind !== 'spent' || decision.stopRequested) return false;
    }
    if (status !== (report.kind === 'started' ? 'launching' : 'active')) return false;
    const execution = report.kind === 'started' ? markRunning(snapshot.execution, report)
      : recordAgentEvent(snapshot.execution, report, item.observedAt);
    if (execution !== snapshot.execution) {
      await deps.store.commit(snapshot.revision, { revision: snapshot.revision + 1, execution }, audit);
    }
    return true;
  });
}

export type DeliveryDependencies = LaunchDependencies;

// SQLiteExecutionStore itself is the Inbox. A caller omitting the explicit
// alias at one of the two entry points must not bypass its checks.
function inboxFor({ store, inbox }: Pick<LaunchDependencies, 'store' | 'inbox'>) {
  if (!('receive' in store) && !('processed' in store)) return inbox;
  if (inbox && !Object.is(inbox, store)) throw new Error('inbox_binding');
  if (!('receive' in store) || typeof store.receive !== 'function'
    || !('processed' in store) || typeof store.processed !== 'function') throw new Error('incomplete_inbox');
  return store as NonNullable<LaunchDependencies['inbox']> & LaunchDependencies['store'];
}

export async function deliver(deps: DeliveryDependencies, journal: SupervisorJournal, intent: LaunchIntent,
  item: Delivery, source: AuditEvent, direct = false) {
  // Imported receipts may prove a contradiction, but cannot replace local termination checks.
  if (item.report.kind === 'exit_confirmed' || item.report.kind === 'never_started_confirmed') {
    const record = journal.read(intent);
    if (record?.terminal && record.terminal.kind !== item.report.kind) {
      const prior = await deps.store.readAttempt(intent);
      if (!prior?.execution.exitEvidence && !prior?.execution.evidenceConflict) {
        // An unpermitted exit is itself a conflict. In the unbound case it must be
        // recorded before Gate verification of the pending cancellation can proceed.
        const gate = deps.gate.launchState(intent);
        const unpermitted = item.report.kind === 'exit_confirmed' && gate.ok && !gate.value.cleared
          && gate.value.run?.id === intent.gateRunId && gate.value.run.phase === 'reserved';
        if (!unpermitted) throw new Error('terminal_pending');
      }
    } else if (!record?.terminal) {
      const prior = await deps.store.readAttempt(intent);
      const contradicted = prior?.execution.evidenceConflict || prior?.execution.exitEvidence
        || (item.report.kind === 'never_started_confirmed' && prior?.execution.launchReports?.length);
      if (!contradicted) throw new Error('termination_unverified');
    }
  }
  const payload = evidence(item);
  const inbox = inboxFor(deps);
  if (inbox) {
    await deps.withAdmission(intent.repositoryId, async () =>
      inbox.receive({ id: item.id, intent, evidence: payload }));
  }
  const audit = { ...source, requestId: randomUUID() as AuditEvent['requestId'], observedAt: item.observedAt };
  if (!await live(deps, journal, intent, item, audit, direct)) {
    const execution = await reconcileOwnedLaunch(deps, intent, payload, audit);
    if (!execution.evidenceConflict && !sealMatches(item, execution)) throw new Error('checkpoint_pending');
  }
  await deps.withAdmission(intent.repositoryId, async () => {
    inbox?.processed(item.id);
    journal.transaction(intent, tx => tx.acknowledge(item.id));
  });
}
