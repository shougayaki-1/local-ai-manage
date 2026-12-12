import type { DispatchFacts } from '../authority.ts';
import { matchesExecution, sameLaunchIntent, validLaunchIntent } from '../launch-intent.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { beginLaunch, recoverLaunchReceipt, requireReconciliation, settleExecution } from '../lifecycle.ts';
import type { Completion, Execution } from '../lifecycle.ts';
import type { Checkpoint, EpochMs, ExitReceipt, Id, LaunchReceipt, RunSpec } from '../model.ts';
import { startInputMatches } from '../observations.ts';
import type { AgentRun, AuditEvent, ExecutionStore, StartInput } from '../ports.ts';
import type { OwnershipGate } from './gate.ts';

export interface LaunchDependencies {
  readonly gate: OwnershipGate;
  readonly store: ExecutionStore;
  readonly repositoryIdFor: (projectId: Id<'project'>) => string | null;
  readonly dispatchFacts: (intent: LaunchIntent) => DispatchFacts;
  /** Serialize admission and Domain/controls mutations by canonical repository across supervisors. */
  readonly withAdmission: <T>(repositoryId: string, action: () => Promise<T>) => Promise<T>;
}

export interface OwnedAgentStarter {
  /** Journal and invoke the one-shot side effect before yielding; the promise represents acknowledgement. */
  start(spec: RunSpec, intent: LaunchIntent, input: StartInput): Promise<AgentRun>;
}

/** A successful Gate commit is a one-shot decision of this invocation. Never replay start on an uncertain response. */
export async function startOwnedExecution(
  deps: LaunchDependencies, intent: LaunchIntent, adapter: OwnedAgentStarter, input: StartInput, audit: AuditEvent,
): Promise<AgentRun> {
  if (!validLaunchIntent(intent)) throw new Error('launch_binding');
  const { response } = await deps.withAdmission(intent.repositoryId, async () => {
    const snapshot = await deps.store.read(intent.taskId);
    if (!snapshot || !matchesExecution(intent, snapshot.execution)
      || deps.repositoryIdFor(snapshot.execution.task.projectId) !== intent.repositoryId) {
      throw new Error('launch_binding');
    }

    const bound = deps.gate.bindV2Launch(intent);
    if (!bound.ok) throw new Error(bound.reason);
    const execution = beginLaunch(snapshot.execution, deps.dispatchFacts(intent), intent);
    const revision = snapshot.revision + 1;
    await deps.store.commit(snapshot.revision, { revision, execution }, audit);

    const released = await deps.gate.releaseV2ForLaunch(intent, deps.store, revision, committed => {
      const facts = deps.dispatchFacts(intent);
      const session = facts.continuation.kind === 'native_resume' ? facts.continuation.session : undefined;
      if (!startInputMatches(committed.attempt.spec, input, session)) throw new Error('start_input');
      return facts;
    });
    if (!released.ok) throw new Error(released.reason);

    // Invoke before leaving admission. The Supervisor journals this exact intent and handles process acknowledgement.
    const response = adapter.start(released.value.attempt.spec, intent, input);
    void response.catch(() => { /* Forwarded after leaving admission. */ });
    return { response };
  });
  return response;
}

export type ReconciliationEvidence = Readonly<{
  launch: LaunchReceipt | null;
  completion: Completion | null;
  exit: ExitReceipt | null;
  observedAt: EpochMs;
  checkpoint?: Checkpoint;
}>;

/** Recovery reads the existing Gate decision and writes evidence; this path has no adapter. */
export async function reconcileOwnedLaunch(
  deps: LaunchDependencies, intent: LaunchIntent, evidence: ReconciliationEvidence, audit: AuditEvent,
): Promise<Execution> {
  if (!validLaunchIntent(intent)) throw new Error('launch_binding');
  return deps.withAdmission(intent.repositoryId, async () => {
    const gate = deps.gate.status(intent.repositoryId);
    if (!gate.ok) throw new Error(gate.reason);
    const run = gate.value.run;
    if (!run?.intent || !sameLaunchIntent(run.intent, intent)) throw new Error('launch_binding');

    const stored = await deps.store.read(intent.taskId);
    if (!stored || !matchesExecution(intent, stored.execution)
      || deps.repositoryIdFor(stored.execution.task.projectId) !== intent.repositoryId
      || (stored.execution.launchIntent && !sameLaunchIntent(stored.execution.launchIntent, intent))
      || (evidence.launch && (!evidence.launch.launchIntent || !sameLaunchIntent(evidence.launch.launchIntent, intent)))
      || (evidence.exit && (!evidence.exit.launchIntent || !sameLaunchIntent(evidence.exit.launchIntent, intent)))) {
      throw new Error('launch_binding');
    }
    if (stored.execution.reservation.status === 'released') return stored.execution;
    if (run.phase === 'reserved' && (evidence.launch || evidence.exit?.kind === 'exit_confirmed')) {
      throw new Error('gate_not_released');
    }
    let execution = requireReconciliation(stored.execution);
    if (evidence.launch) execution = recoverLaunchReceipt(execution, evidence.launch);
    execution = settleExecution(execution, evidence.completion, evidence.exit, evidence.observedAt, evidence.checkpoint);
    if (execution !== stored.execution) {
      await deps.store.commit(stored.revision, { revision: stored.revision + 1, execution }, audit);
    }
    return execution;
  });
}

/** Clear the Gate slot only after an independently committed Domain release. */
export async function settleOwnedLaunch(deps: LaunchDependencies, intent: LaunchIntent) {
  if (!validLaunchIntent(intent)) throw new Error('launch_binding');
  return deps.withAdmission(intent.repositoryId, async () => {
    const stored = await deps.store.read(intent.taskId);
    if (!stored || deps.repositoryIdFor(stored.execution.task.projectId) !== intent.repositoryId) {
      throw new Error('launch_binding');
    }
    return deps.gate.settleV2(intent, deps.store);
  });
}
