import { randomUUID } from 'node:crypto';
import type { DispatchFacts } from '../authority.ts';
import { matchesExecution, sameLaunchIntent, validLaunchIntent } from '../launch-intent.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { beginLaunch, recordAgentEvent, recordUnpermittedLaunch, recoverLaunchReceipt, requireReconciliation, settleExecution } from '../lifecycle.ts';
import type { AgentEvent, Completion, Execution } from '../lifecycle.ts';
import { parseId } from '../model.ts';
import type { Checkpoint, EpochMs, ExitReceipt, Id, LaunchReceipt, RunSpec } from '../model.ts';
import { snapshotStartInput } from '../observations.ts';
import type { AgentRun, AuditEvent, ExecutionStore, StartInput } from '../ports.ts';
import { assertStartInput } from './gate.ts';
import type { OwnershipGate, RepositoryAdmission } from './gate.ts';

export interface LaunchDependencies {
  readonly gate: OwnershipGate;
  readonly store: ExecutionStore;
  /** The same synchronous Inbox receives deliveries and verifies replays at settlement. */
  readonly inbox?: {
    receive(item: { id: string; intent: LaunchIntent; evidence: ReconciliationEvidence }): void;
    processed(id: string): void;
  };
  readonly repositoryIdFor: (projectId: Id<'project'>) => string | null;
  readonly dispatchFacts: (intent: LaunchIntent) => DispatchFacts;
  /** Serialize admission and Domain/controls mutations by canonical repository across supervisors. */
  readonly withAdmission: RepositoryAdmission;
}

export interface OwnedAgentStarter {
  /** Journal and invoke the one-shot side effect before yielding; the promise represents acknowledgement. */
  start(spec: RunSpec, intent: LaunchIntent, input: StartInput): Promise<AgentRun>;
}

/** A successful Gate commit is a one-shot decision of this invocation. Never replay start on an uncertain response. */
export async function startOwnedExecution(
  deps: LaunchDependencies, intent: LaunchIntent, adapter: OwnedAgentStarter, input: StartInput, audit: AuditEvent,
): Promise<AgentRun> {
  intent = structuredClone(intent);
  if (!validLaunchIntent(intent)) throw new Error('launch_binding');
  const payload = snapshotStartInput(input);
  if (!payload) throw new Error('domain_denied');
  const { response } = await deps.withAdmission(intent.repositoryId, async () => {
    const snapshot = await deps.store.read(intent.taskId);
    if (!snapshot || !matchesExecution(intent, snapshot.execution)
      || deps.repositoryIdFor(snapshot.execution.task.projectId) !== intent.repositoryId) {
      throw new Error('launch_binding');
    }

    const gateState = deps.gate.launchState(intent);
    if (!gateState.ok) throw new Error(gateState.reason);
    const { owner, run } = gateState.value;
    if (owner.engine !== intent.engine || owner.epoch !== intent.ownerEpoch) throw new Error('stale_owner');
    if (run?.id !== intent.gateRunId || run.phase !== 'reserved') throw new Error('stale_run');
    if (run.gateOnly || run.intent && !sameLaunchIntent(run.intent, intent)) throw new Error('launch_binding');
    if (await deps.store.launchBlocked(intent)) throw new Error('manual_reconciliation');

    const dispatchFacts = deps.dispatchFacts(intent);
    assertStartInput(snapshot.execution.attempt.spec, payload, dispatchFacts);
    await deps.store.registerLaunchIntent(intent, snapshot.revision, audit);
    const bound = deps.gate.bindV2Launch(intent);
    if (!bound.ok) throw new Error(bound.reason);
    const current = deps.dispatchFacts(intent);
    assertStartInput(snapshot.execution.attempt.spec, payload, current);
    const execution = beginLaunch(snapshot.execution, current, intent);
    const revision = snapshot.revision + 1;
    await deps.store.commit(snapshot.revision, { revision, execution }, audit);

    const released = await deps.gate.releaseV2ForLaunch(intent, deps.store, revision, () => deps.dispatchFacts(intent), payload);
    if (!released.ok) throw new Error(released.reason);

    // Invoke before leaving admission. The Supervisor journals this exact intent and handles process acknowledgement.
    const response = adapter.start(released.value.attempt.spec, intent, payload);
    void response.catch(() => { /* Forwarded after leaving admission. */ });
    return { response };
  });
  return response;
}

export type ReconciliationEvidence = Readonly<{
  launch: LaunchReceipt | null;
  events?: readonly Exclude<AgentEvent, Completion>[];
  completion: Completion | null;
  exit: ExitReceipt | null;
  observedAt: EpochMs;
  checkpoint?: Checkpoint;
}>;

function matchesReceipt(intent: LaunchIntent, receipt: LaunchReceipt | ExitReceipt | null): boolean {
  return !receipt || !!receipt.launchIntent && sameLaunchIntent(intent, receipt.launchIntent)
    && receipt.reservationId === intent.reservationId && receipt.attemptId === intent.attemptId
    && receipt.workerId === intent.workerId && receipt.ownerEpoch === intent.ownerEpoch && receipt.fence === intent.fence;
}

/** Recovery writes evidence under the admission lane used to launch and clear the Gate. */
export async function reconcileOwnedLaunch(
  deps: LaunchDependencies, intent: LaunchIntent, evidence: ReconciliationEvidence, audit: AuditEvent,
): Promise<Execution> {
  intent = structuredClone(intent);
  evidence = structuredClone(evidence);
  if (!validLaunchIntent(intent) || !matchesReceipt(intent, evidence.launch) || !matchesReceipt(intent, evidence.exit)) {
    throw new Error('launch_binding');
  }
  return deps.withAdmission(intent.repositoryId, async () => {
    const gate = deps.gate.launchState(intent);
    if (!gate.ok) throw new Error(gate.reason);
    const { cleared, owner, run } = gate.value;
    const active = run?.id === intent.gateRunId ? run : null;
    const prior = await deps.store.readAttempt(intent);
    if (cleared) {
      if (!prior || prior.execution.reservation.status !== 'released') throw new Error('manual_reconciliation');
    } else if (!active || active.gateOnly || owner.engine !== intent.engine || owner.epoch !== intent.ownerEpoch
      || active.intent && !sameLaunchIntent(active.intent, intent)) {
      throw new Error('launch_binding');
    } else if (!active.intent && !prior) {
      throw new Error('manual_reconciliation');
    }
    const historical = prior?.execution.reservation.status === 'released' ? prior : null;
    const stored = historical ? null : await deps.store.read(intent.taskId);
    const current = historical?.execution ?? stored?.execution;
    if (!current || !matchesExecution(intent, current)
      || deps.repositoryIdFor(current.task.projectId) !== intent.repositoryId
      || current.launchIntent && !sameLaunchIntent(current.launchIntent, intent)) throw new Error('launch_binding');

    const permitted = cleared?.launchPermitted ?? active?.phase === 'released';
    const bound = current.launchIntent ? current : { ...current, launchIntent: intent };
    let execution = bound.reservation.status === 'released' ? bound : requireReconciliation(bound);
    if (!permitted && (evidence.launch || evidence.events?.length || evidence.completion || evidence.exit?.kind === 'exit_confirmed')) {
      execution = recordUnpermittedLaunch(execution, evidence.launch);
    } else if (evidence.launch) {
      execution = recoverLaunchReceipt(execution, evidence.launch);
    }

    if (active && !active.intent && !execution.evidenceConflict) {
      if (evidence.exit?.kind !== 'never_started_confirmed') throw new Error('manual_reconciliation');
      const verified = deps.gate.verifyUnboundCancellation(intent);
      if (!verified.ok) throw new Error(verified.reason);
    }
    for (const event of evidence.events ?? []) {
      execution = recordAgentEvent(execution, event, evidence.observedAt);
    }
    execution = settleExecution(execution, evidence.completion, evidence.exit, evidence.observedAt, evidence.checkpoint);
    if (execution === current) return execution;

    if (historical) {
      if (cleared && execution.evidenceConflict) {
        // Prevent both engines from admitting new work even if the history write must be retried.
        const held = deps.gate.requireManualReview(intent, audit);
        if (!held.ok) throw new Error(held.reason);
      }
      await deps.store.commitReleasedAttempt(historical.revision, execution, historical.gateRelease, audit);
    } else if (stored) {
      await deps.store.commit(stored.revision, { revision: stored.revision + 1, execution }, audit);
    }
    return execution;
  });
}

/** Clear the Gate slot only after an independently committed Domain release. */
export async function settleOwnedLaunch(deps: LaunchDependencies, intent: LaunchIntent, audit?: AuditEvent) {
  intent = structuredClone(intent);
  if (!validLaunchIntent(intent)) throw new Error('launch_binding');
  const now = Date.now();
  return deps.gate.settleV2(intent, {
    store: deps.store,
    inbox: deps.inbox,
    withAdmission: deps.withAdmission,
    matchesRepository: record => deps.repositoryIdFor(record.execution.task.projectId) === intent.repositoryId,
    audit: audit ?? {
      requestId: parseId<'request'>(randomUUID()), actorId: 'ownership-gate',
      reason: 'gate_release_confirmed', eventAt: now, observedAt: now,
    },
  });
}
