import { isDeepStrictEqual } from 'node:util';
import {
  approvalCovers, dispatchEnabled, isTimestamp, launchBlock, sameDiff, sameRoute, sameScope, sameWorktree, taskScope,
} from './authority.ts';
import type { DispatchControls, DispatchFacts } from './authority.ts';
import { matchesExecution, sameLaunchIntent, validLaunchIntent } from './launch-intent.ts';
import type { LaunchIntent } from './launch-intent.ts';
import type {
  Approval, ApprovalTarget, Attempt, Checkpoint, Diff, EpochMs, ExecutionOutcome,
  ExitReceipt, Id, LaunchReceipt, QuotaObservation, Reservation, Revision, Session, Task, Verification,
} from './model.ts';

export type Execution = Readonly<{
  task: Task;
  attempt: Attempt;
  reservation: Reservation;
  launchClaimed?: true;
  launchIntent?: LaunchIntent;
  events?: readonly AgentEvent[];
  launchReports?: readonly LaunchReceipt[];
  exitReports?: readonly ExitReceipt[];
  exitEvidence?: ExitReceipt;
  evidenceConflict?: true;
}>;

function requireState(condition: unknown, code: string): asserts condition {
  if (!condition) throw new Error(code);
}

export function reserveTask(
  task: Task, attempt: Attempt, reservation: Reservation, controls: DispatchControls,
  repairVerification?: Verification,
): Execution {
  const { spec } = attempt;
  requireState(dispatchEnabled(controls), 'dispatch_paused');
  const repair = task.status === 'verifying' && Number.isSafeInteger(task.repairBudget)
    && task.repairsUsed < task.repairBudget && task.checkpointId
    && task.checkpointId === repairVerification?.checkpointId && repairVerification.verdict === 'failed'
    && Boolean(repairVerification.evidenceRef) && sameScope(taskScope(task), repairVerification.scope)
    && sameDiff(spec.diff, repairVerification.diff);
  requireState((task.status === 'queued' && spec.stage !== 'repair') || (repair && spec.stage === 'repair'), 'task_not_reservable');
  requireState(sameScope(taskScope(task), spec.scope) && task.attemptId !== attempt.id
    && attempt.id === spec.attemptId && attempt.number === task.attemptCount + 1
    && attempt.status === 'reserved' && attempt.sessionId === null && attempt.lastSequence === 0
    && attempt.completion === null && attempt.effectiveRoute === null
    && reservation.status === 'reserved' && reservation.id === spec.reservationId
    && reservation.taskId === task.id && reservation.attemptId === attempt.id
    && Boolean(reservation.ownerEpoch) && Boolean(spec.fence) && spec.fence === reservation.fence
    && sameRoute(spec.route, reservation.route) && sameWorktree(spec.worktree, reservation.worktree), 'reservation_binding');
  return {
    task: { ...task, status: 'reserved', attemptId: attempt.id, attemptCount: attempt.number,
      repairsUsed: task.repairsUsed + (spec.stage === 'repair' ? 1 : 0), revision: task.revision + 1 },
    attempt,
    reservation,
  };
}

export function beginLaunch(execution: Execution, facts: DispatchFacts, launchIntent?: LaunchIntent): Execution {
  const { attempt, reservation } = execution;
  requireState(attempt.status === 'reserved' && reservation.status === 'reserved' && !execution.evidenceConflict,
    'launch_already_claimed');
  requireLaunchFacts(execution, facts);
  if (launchIntent) {
    requireState(validLaunchIntent(launchIntent) && matchesExecution(launchIntent, execution), 'launch_binding');
  }
  return {
    ...execution, launchClaimed: true, ...(launchIntent && { launchIntent }),
    attempt: { ...attempt, status: 'launching', revision: attempt.revision + 1 },
    reservation: { ...reservation, status: 'launching', revision: reservation.revision + 1 },
  };
}

function requireLaunchFacts(execution: Execution, facts: DispatchFacts): void {
  const blocked = launchBlock(execution.task, execution.attempt, execution.reservation, facts);
  if (blocked) throw new Error(blocked);
}

/** Supervisor invokes on the committed launching snapshot, immediately before the process side effect. */
export function authorizeAgentStart(execution: Execution, facts: DispatchFacts): void {
  requireState(execution.attempt.status === 'launching' && execution.reservation.status === 'launching'
    && !execution.evidenceConflict,
    'launch_not_claimed');
  requireLaunchFacts(execution, facts);
}

function owns(execution: Execution, receipt: LaunchReceipt | ExitReceipt): boolean {
  const { reservation, launchIntent } = execution;
  if (launchIntent && (!receipt.launchIntent || !sameLaunchIntent(launchIntent, receipt.launchIntent))) return false;
  if (receipt.launchIntent && !matchesExecution(receipt.launchIntent, execution)) return false;
  return receipt.reservationId === reservation.id && receipt.attemptId === reservation.attemptId
    && receipt.workerId === reservation.workerId && receipt.ownerEpoch === reservation.ownerEpoch
    && receipt.fence === reservation.fence;
}

export function markRunning(execution: Execution, receipt: LaunchReceipt): Execution {
  const { task, attempt, reservation } = execution;
  requireState(task.status === 'reserved' && attempt.status === 'launching' && reservation.status === 'launching'
    && receipt.kind === 'started' && owns(execution, receipt), 'launch_receipt');
  const observed = { ...attempt, effectiveRoute: receipt.effectiveRoute };
  const recorded = recordLaunchReport({ ...execution, attempt: observed }, receipt);
  if (contradictoryReceipts(recorded)) {
    return conflictingEvidence(recorded);
  }
  return {
    ...recorded,
    task: { ...task, status: 'running', revision: task.revision + 1 },
    attempt: { ...observed, status: 'running', revision: attempt.revision + 1,
      sessionId: attempt.spec.intent.kind === 'native_resume' ? attempt.spec.intent.sessionId : null },
    reservation: { ...reservation, status: 'active', revision: reservation.revision + 1 },
  };
}

function recordLaunchReport(execution: Execution, receipt: LaunchReceipt): Execution {
  const reports = execution.launchReports ?? [];
  return reports.some(prior => isDeepStrictEqual(prior, receipt)) ? execution
    : { ...execution, launchReports: [...reports, receipt] };
}

/** Preserve supervisor reports that contradict the Gate's durable launch decision. */
export function recordUnpermittedLaunch(execution: Execution, receipt: LaunchReceipt | null): Execution {
  if (receipt) requireState(receipt.kind === 'started' && owns(execution, receipt), 'launch_receipt');
  return conflictingEvidence(receipt ? recordLaunchReport(execution, receipt) : execution);
}

/** Record trusted supervisor evidence for a previously committed launch. This grants no start authority. */
export function recoverLaunchReceipt(execution: Execution, receipt: LaunchReceipt): Execution {
  const { task, attempt, reservation } = execution;
  requireState(receipt.kind === 'started' && owns(execution, receipt), 'launch_receipt');
  const canceled = execution.exitEvidence?.kind === 'never_started_confirmed'
    || execution.exitReports?.some(report => report.kind === 'never_started_confirmed');
  const recorded = recordLaunchReport(execution, receipt);
  if (execution.evidenceConflict) return recorded;
  if (canceled) return conflictingEvidence(recorded);
  if (attempt.effectiveRoute && sameRoute(attempt.effectiveRoute, receipt.effectiveRoute)) return recorded;
  requireState((task.status === 'reconcile_required' && attempt.status === 'reconcile_required'
    && reservation.status === 'reconciling' && execution.launchClaimed)
    || reservation.status === 'released' && attempt.effectiveRoute, 'launch_not_recoverable');
  if (attempt.effectiveRoute || !sameRoute(attempt.spec.route, receipt.effectiveRoute)) {
    return conflictingEvidence(recorded);
  }
  return {
    ...recorded,
    attempt: {
      ...attempt, effectiveRoute: receipt.effectiveRoute, revision: attempt.revision + 1,
      sessionId: attempt.spec.intent.kind === 'native_resume' ? attempt.spec.intent.sessionId : attempt.sessionId,
    },
  };
}

export type AgentEventHeader = Readonly<{
  version: 1;
  attemptId: Id<'attempt'>;
  sequence: number;
  occurredAt: EpochMs;
}>;

export type AgentEvent = AgentEventHeader & (
  | Readonly<{ kind: 'progress'; messageRef: string }>
  | Readonly<{ kind: 'session'; session: Session }>
  | Readonly<{ kind: 'quota'; observation: QuotaObservation }>
  | Readonly<{ kind: 'complete'; outcome: ExecutionOutcome }>
);

export type Completion = Extract<AgentEvent, { kind: 'complete' }>;

/** Used both for live delivery and replay of the persisted journal. */
export function eventOrder(
  attemptId: Id<'attempt'>, accepted: readonly AgentEvent[], terminal: boolean, event: AgentEvent, observedAt: EpochMs,
): 'next' | 'replayed' | 'conflict' {
  requireState(event.version === 1 && event.attemptId === attemptId, 'event_identity');
  requireState(Number.isSafeInteger(event.sequence) && event.sequence > 0, 'event_sequence');
  requireState(isTimestamp(event.occurredAt), 'event_timestamp');
  if (event.sequence <= accepted.length) {
    return isDeepStrictEqual(accepted[event.sequence - 1], event) ? 'replayed' : 'conflict';
  }
  requireState(event.sequence === accepted.length + 1, 'event_gap');
  requireState(isTimestamp(observedAt) && event.occurredAt <= observedAt, 'event_timestamp');
  return terminal ? 'conflict' : 'next';
}

function deliveryOrder(execution: Execution, event: AgentEvent, observedAt: EpochMs) {
  const { attempt, events = [] } = execution;
  requireState(execution.evidenceConflict || events.length === attempt.lastSequence, 'event_gap');
  return eventOrder(attempt.id, events, !!attempt.completion || execution.reservation.status === 'released', event, observedAt);
}

export function contradictoryReceipts(execution: Execution): boolean {
  const { attempt, launchReports = [], exitEvidence, exitReports = exitEvidence ? [exitEvidence] : [] } = execution;
  return exitReports.some(report => report.kind !== exitEvidence?.kind)
    || (exitEvidence?.kind === 'never_started_confirmed'
      && (launchReports.length > 0 || !!attempt.effectiveRoute || attempt.lastSequence > 0))
    || !!launchReports.length !== !!attempt.effectiveRoute
    || launchReports.some(report => !sameRoute(report.effectiveRoute, attempt.spec.route))
    || (!!attempt.effectiveRoute && !sameRoute(attempt.effectiveRoute, attempt.spec.route));
}

function conflictingEvidence(execution: Execution): Execution {
  if (execution.evidenceConflict) return execution;
  const waiting = execution.reservation.status === 'released' ? execution : requireReconciliation(execution);
  return {
    ...waiting,
    evidenceConflict: true,
    attempt: { ...waiting.attempt, revision: waiting.attempt.revision + 1 },
  };
}

export function recordAgentEvent(
  execution: Execution, event: Exclude<AgentEvent, Completion>, observedAt: EpochMs,
): Execution {
  const { task, attempt } = execution;
  const order = deliveryOrder(execution, event, observedAt);
  if (order === 'replayed' || execution.evidenceConflict) return execution;
  if (order === 'conflict') return conflictingEvidence({ ...execution, events: [...execution.events ?? [], event] });
  requireState((attempt.status === 'running' && task.status === 'running')
    || (attempt.status === 'reconcile_required' && task.status === 'reconcile_required'
      && attempt.effectiveRoute && sameRoute(attempt.spec.route, attempt.effectiveRoute)), 'attempt_not_running');
  if (event.kind === 'quota') {
    const { backend } = attempt.spec.route;
    requireState(backend.kind === 'remote' && backend.quotaPoolIds.includes(event.observation.poolId)
      && isTimestamp(event.observation.observedAt) && event.observation.observedAt <= observedAt, 'quota_binding');
  }
  if (event.kind === 'session') {
    const { session } = event;
    const { spec } = attempt;
    requireState(session.taskId === task.id && session.status === 'active' && Boolean(session.nativeId)
      && session.namespace === spec.sessionNamespace && sameWorktree(session.worktree, spec.worktree)
      && sameRoute(session.route, spec.route) && (attempt.sessionId === null || attempt.sessionId === session.id)
      && (spec.intent.kind === 'native_resume'
        ? session.id === spec.intent.sessionId
        : session.createdBy === attempt.id && (attempt.sessionId !== null || session.id !== task.sessionId)), 'session_binding');
  }
  return {
    ...execution, events: [...execution.events ?? [], event],
    attempt: {
      ...attempt, lastSequence: event.sequence, revision: attempt.revision + 1,
      sessionId: event.kind === 'session' ? event.session.id : attempt.sessionId,
    },
    task: event.kind === 'session' && event.session.id !== task.sessionId
      ? { ...task, sessionId: event.session.id, revision: task.revision + 1 }
      : task,
  };
}

export function requireReconciliation(execution: Execution): Execution {
  const { task, attempt, reservation } = execution;
  requireState(reservation.status !== 'released', 'reservation_released');
  if (reservation.status === 'reconciling') return execution;
  return {
    ...execution,
    ...(reservation.status === 'launching' ? { launchClaimed: true as const } : {}),
    task: { ...task, status: 'reconcile_required', revision: task.revision + 1 },
    attempt: { ...attempt, status: 'reconcile_required', revision: attempt.revision + 1 },
    reservation: { ...reservation, status: 'reconciling', revision: reservation.revision + 1 },
  };
}

/** A transport outcome and an independently obtained supervisor receipt are separate evidence. */
export function settleExecution(
  execution: Execution, completion: Completion | null, exit: ExitReceipt | null, observedAt: EpochMs,
  checkpoint?: Checkpoint,
): Execution {
  const { task, reservation } = execution;
  let pending = execution;
  if (exit && owns(execution, exit)
    && (exit.kind === 'exit_confirmed' || exit.kind === 'never_started_confirmed')) {
    const reports = execution.exitReports ?? (execution.exitEvidence ? [execution.exitEvidence] : []);
    if (!reports.some(prior => isDeepStrictEqual(prior, exit))) {
      pending = { ...execution, exitReports: [...reports, exit], exitEvidence: execution.exitEvidence ?? exit,
        attempt: { ...execution.attempt, revision: execution.attempt.revision + 1 } };
    }
    if (pending.exitEvidence?.kind !== exit.kind) pending = conflictingEvidence(pending);
  }
  if (completion && !pending.evidenceConflict) {
    const order = deliveryOrder(pending, completion, observedAt);
    if (order === 'conflict') {
      const events = pending.events ?? [];
      if (!events.some(prior => isDeepStrictEqual(prior, completion))) {
        pending = conflictingEvidence({ ...pending, events: [...events, completion] });
      }
    } else if (order === 'next') {
      const { attempt } = pending;
      requireState(attempt.status === 'running' || attempt.status === 'reconcile_required', 'unexpected_completion');
      pending = { ...pending, attempt: {
        ...attempt, lastSequence: completion.sequence, revision: attempt.revision + 1,
        completion: { sequence: completion.sequence, occurredAt: completion.occurredAt, observedAt, outcome: completion.outcome },
      }, events: [...pending.events ?? [], completion] };
    }
  }
  const { attempt } = pending;
  const neverStarted = pending.exitEvidence?.kind === 'never_started_confirmed';
  if (contradictoryReceipts(pending)) {
    return conflictingEvidence(pending);
  }
  if (reservation.status === 'released' || pending.evidenceConflict) return pending;
  const awaitingExit = pending;
  if (!pending.exitEvidence) return requireReconciliation(awaitingExit);

  const outcome = attempt.completion?.outcome;
  // A confirmed process exit can still leave unknown side effects.
  if (!neverStarted && (!outcome || outcome.kind === 'unknown' || !attempt.effectiveRoute
    || !sameRoute(attempt.spec.route, attempt.effectiveRoute))) {
    return requireReconciliation(awaitingExit);
  }

  let status: Task['status'] = 'blocked';
  let checkpointId = task.checkpointId;
  if (outcome?.kind === 'candidate') {
    if ((attempt.spec.intent.kind === 'handoff' && attempt.sessionId === null)
      || !checkpoint || checkpoint.id !== outcome.checkpointId || checkpoint.status !== 'sealed'
      || checkpoint.attemptId !== attempt.id || !sameScope(checkpoint.scope, taskScope(task))
      || !sameWorktree(checkpoint.worktree, attempt.spec.worktree) || checkpoint.diff.base !== attempt.spec.diff.base
      || !checkpoint.diff.head || !checkpoint.diff.digest || !checkpoint.artifactDigest) {
      return requireReconciliation(awaitingExit);
    }
    checkpointId = checkpoint.id;
    status = 'verifying';
  } else if (outcome?.kind === 'failed' && outcome.error.kind === 'quota_limited') {
    const { backend } = attempt.spec.route;
    if (outcome.error.evidence === 'structured' && backend.kind === 'remote'
      && backend.quotaPoolIds.includes(outcome.error.poolId)) status = 'quota_wait';
  }

  return {
    ...awaitingExit,
    task: { ...task, status, checkpointId, lastOutcome: outcome ?? { kind: 'interrupted' }, revision: task.revision + 1 },
    attempt: {
      ...attempt, status: status === 'verifying' ? 'succeeded'
        : neverStarted || outcome?.kind === 'interrupted' ? 'interrupted' : 'failed',
      revision: attempt.revision + 1,
    },
    reservation: { ...reservation, status: 'released', revision: reservation.revision + 1 },
  };
}

export function pauseQueuedTask(task: Task): Task {
  requireState(task.status === 'queued', 'task_not_queued');
  return { ...task, status: 'paused', revision: task.revision + 1 };
}

export function requeueTask(task: Task, cause: 'operator_resume' | 'quota_recovered' | 'human_recovery'): Task {
  requireState((task.status === 'paused' && cause === 'operator_resume')
    || (task.status === 'quota_wait' && cause === 'quota_recovered')
    || ((task.status === 'blocked' || task.status === 'failed') && cause === 'human_recovery'), 'task_not_requeueable');
  return { ...task, status: 'queued', revision: task.revision + 1 };
}

export function exhaustRepairs(task: Task, checkpoint: Checkpoint, verification: Verification): Task {
  requireState(task.status === 'verifying' && task.repairsUsed >= task.repairBudget
    && task.checkpointId === checkpoint.id && checkpoint.status === 'sealed' && checkpoint.attemptId === task.attemptId
    && sameScope(taskScope(task), checkpoint.scope) && sameDiff(checkpoint.diff, verification.diff)
    && checkpoint.id === verification.checkpointId && sameScope(taskScope(task), verification.scope)
    && verification.verdict === 'failed' && verification.evidenceRef, 'repair_budget_remaining');
  return { ...task, status: 'failed', revision: task.revision + 1 };
}

type PublicationFacts = Readonly<{
  checkpoint: Checkpoint;
  verification: Verification;
  currentDiff: Diff;
  currentPolicyRevision: Revision;
  requiredApprovals: readonly ApprovalTarget[];
  approvals: readonly Approval[];
  now: EpochMs;
}>;

function publicationApproved(task: Task, facts: PublicationFacts): boolean {
  const { checkpoint, verification, currentDiff, currentPolicyRevision, requiredApprovals, approvals, now } = facts;
  const scope = taskScope(task);
  requireState(currentPolicyRevision === task.policyRevision && checkpoint.id === task.checkpointId
    && checkpoint.status === 'sealed' && checkpoint.attemptId === task.attemptId && sameScope(checkpoint.scope, scope)
    && verification.checkpointId === checkpoint.id && sameScope(verification.scope, scope)
    && verification.verdict === 'passed' && verification.evidenceRef
    && sameDiff(currentDiff, checkpoint.diff) && sameDiff(currentDiff, verification.diff), 'verification_binding');
  return requiredApprovals.every(target => target.operation === 'publish' && sameDiff(target.diff, currentDiff)
    && approvals.some(grant => approvalCovers(grant, scope, target, now)));
}

export function preparePublication(task: Task, facts: PublicationFacts): Task {
  requireState(task.status === 'verifying' || task.status === 'approval_required', 'task_not_verifying');
  if (publicationApproved(task, facts)) {
    return { ...task, status: 'publishing', revision: task.revision + 1,
      publication: { checkpointId: facts.checkpoint.id, diff: facts.currentDiff } };
  }
  return task.status === 'approval_required' ? task
    : { ...task, status: 'approval_required', revision: task.revision + 1 };
}

export function authorizePublication(task: Task, facts: PublicationFacts): void {
  requireState(task.status === 'publishing' && task.publication?.checkpointId === facts.checkpoint.id
    && sameDiff(task.publication.diff, facts.currentDiff) && publicationApproved(task, facts), 'publication_binding');
}

export function recordDraft(task: Task, verified: {
  taskId: Task['id']; checkpointId: Id<'checkpoint'>; diff: Diff; draftPrId: Id<'pullRequest'>;
}): Task {
  requireState(task.status === 'publishing' && verified.taskId === task.id
    && task.publication?.checkpointId === verified.checkpointId
    && sameDiff(task.publication.diff, verified.diff), 'draft_binding');
  return { ...task, status: 'review', draftPrId: verified.draftPrId, revision: task.revision + 1 };
}

export function recordMerged(task: Task, observed: { draftPrId: Id<'pullRequest'> }): Task {
  requireState(task.status === 'review' && task.draftPrId === observed.draftPrId, 'merge_binding');
  return { ...task, status: 'completed', revision: task.revision + 1 };
}
