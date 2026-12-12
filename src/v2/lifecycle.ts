import { isDeepStrictEqual } from 'node:util';
import {
  approvalCovers, canResume, dispatchEnabled, isTimestamp, launchBlock, sameDiff, sameRoute, sameScope, sameWorktree, taskScope,
} from './authority.ts';
import type { DispatchControls, DispatchFacts } from './authority.ts';
import { matchesExecution, sameLaunchIntent, validLaunchIntent } from './launch-intent.ts';
import type { LaunchIntent } from './launch-intent.ts';
import { parseId } from './model.ts';
import { acceptQuotaObservation, checkpointShape } from './observations.ts';
import type {
  Approval, ApprovalTarget, Attempt, Checkpoint, Diff, EpochMs, ExecutionOutcome,
  ExitReceipt, Id, LaunchReceipt, QuotaObservation, Reservation, Revision, Session, Task, Verification,
} from './model.ts';

// Persist decisions and observations, never prompts, credentials or live policy facts.
type EvidenceCommand =
  | { kind: 'claim'; resume: Session | null }
  | { kind: 'running' | 'recover'; receipt: LaunchReceipt }
  | { kind: 'unpermitted'; receipt: LaunchReceipt | null }
  | { kind: 'wait' }
  | { kind: 'event'; event: AgentEvent; observedAt: EpochMs }
  | { kind: 'settle'; completion: Completion | null; exit: ExitReceipt | null; observedAt: EpochMs; checkpoint?: Checkpoint };

type Journal = Readonly<{
  task: Task;
  attemptRevision: Revision;
  reservationRevision: Revision;
  commands: readonly Readonly<EvidenceCommand>[];
}>;

export type Execution = Readonly<{
  journal?: Journal;
  repairVerification?: Verification;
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
  requireState(dispatchEnabled(controls), 'dispatch_paused');
  return projectReservation(task, attempt, reservation, repairVerification);
}

export function projectReservation(
  task: Task, attempt: Attempt, reservation: Reservation, repairVerification?: Verification,
): Execution {
  const { spec } = attempt;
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
    ...(repair && { repairVerification }),
  };
}

export function beginLaunch(execution: Execution, facts: DispatchFacts, launchIntent?: LaunchIntent): Execution {
  requireLaunchFacts(execution, facts);
  if (launchIntent) {
    requireState((!execution.launchIntent || sameLaunchIntent(execution.launchIntent, launchIntent))
      && validLaunchIntent(launchIntent) && matchesExecution(launchIntent, execution), 'launch_binding');
  }
  const resume = facts.continuation.kind === 'native_resume' ? facts.continuation.session : null;
  return apply(launchIntent ? { ...execution, launchIntent } : execution, { kind: 'claim', resume });
}

function claim(execution: Execution, resume: Session | null): Execution {
  const { task, attempt, reservation } = execution;
  const { spec } = attempt;
  requireState(attempt.status === 'reserved' && reservation.status === 'reserved' && !execution.evidenceConflict,
    'launch_already_claimed');
  requireState(spec.intent.kind === 'native_resume' ? resume && canResume(resume, spec) && task.sessionId === resume.id
    : !resume && (spec.intent.kind === 'fresh' ? !task.sessionId && !task.checkpointId
      : spec.intent.kind === 'handoff' && task.checkpointId === spec.intent.checkpointId), 'session_binding');
  return {
    ...execution, launchClaimed: true,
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
  if (facts.continuation.kind === 'native_resume') {
    requireState(isDeepStrictEqual(resumeSource(execution), facts.continuation.session), 'session_binding');
  }
}

function owns(execution: Execution, receipt: LaunchReceipt | ExitReceipt): boolean {
  const { reservation, launchIntent } = execution;
  if (launchIntent && (!receipt.launchIntent || !sameLaunchIntent(launchIntent, receipt.launchIntent))) return false;
  if (!launchIntent && receipt.launchIntent) return false;
  return receipt.reservationId === reservation.id && receipt.attemptId === reservation.attemptId
    && receipt.workerId === reservation.workerId && receipt.ownerEpoch === reservation.ownerEpoch
    && receipt.fence === reservation.fence;
}

function running(execution: Execution, receipt: LaunchReceipt): Execution {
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
function unpermitted(execution: Execution, receipt: LaunchReceipt | null): Execution {
  if (receipt) requireState(receipt.kind === 'started' && owns(execution, receipt), 'launch_receipt');
  return conflictingEvidence(receipt ? recordLaunchReport(execution, receipt) : execution);
}

/** Record trusted supervisor evidence for a previously committed launch. This grants no start authority. */
function recover(execution: Execution, receipt: LaunchReceipt): Execution {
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

export function resumeSource(execution: Execution) {
  const first = execution.journal?.commands[0];
  return first?.kind === 'claim' ? first.resume : null;
}

const nonempty = (value: unknown) => typeof value === 'string' && value.trim().length > 0;

function validateOutcome(outcome: ExecutionOutcome, attempt: Attempt) {
  switch (outcome.kind) {
    case 'interrupted':
    case 'unknown': return;
    case 'candidate': parseId(outcome.checkpointId); return;
    case 'failed': {
      const { error } = outcome;
      requireState(nonempty(error.diagnosticRef), 'error_binding');
      if (error.kind === 'quota_limited') {
        const { backend } = attempt.spec.route;
        requireState(error.evidence === 'structured' && backend.kind === 'remote'
          && backend.quotaPoolIds.includes(error.poolId)
          && (error.resetsAt === null || isTimestamp(error.resetsAt)), 'quota_binding');
      } else {
        requireState(['content_safety', 'copyright_filter', 'unknown_agent_error', 'network_error', 'auth_error',
          'billing_blocked', 'context_limited', 'machine_overloaded', 'permission_denied'].includes(error.kind)
          && ['structured', 'versioned_diagnostic', 'unknown'].includes(error.evidence), 'error_binding');
      }
      return;
    }
    default: throw new Error('event_outcome');
  }
}

function validateEvent(execution: Execution, event: AgentEvent, observedAt: EpochMs) {
  const { task, attempt } = execution;
  const { spec } = attempt;
  requireState(event.version === 1 && event.attemptId === attempt.id, 'event_identity');
  requireState(Number.isSafeInteger(event.sequence) && event.sequence > 0, 'event_sequence');
  requireState(isTimestamp(event.occurredAt) && isTimestamp(observedAt) && event.occurredAt <= observedAt, 'event_timestamp');
  switch (event.kind) {
    case 'complete': return validateOutcome(event.outcome, attempt);
    case 'progress': return requireState(nonempty(event.messageRef), 'progress_binding');
    case 'quota': {
      const q = event.observation;
      requireState(spec.route.backend.kind === 'remote' && spec.route.backend.quotaPoolIds.includes(q.poolId)
        && acceptQuotaObservation(null, q, observedAt) === q && isTimestamp(q.topologyRevision)
        && ['available', 'unknown', 'unavailable', 'limited'].includes(q.status)
        && (q.status !== 'limited' || q.resetsAt === null || isTimestamp(q.resetsAt)), 'quota_binding');
      return;
    }
    case 'session': {
      const { session } = event;
      parseId(session.id);
      parseId(session.createdBy);
      const source = resumeSource(execution) ?? execution.events?.find(e => e.kind === 'session')?.session;
      requireState(session.taskId === task.id && session.status === 'active' && nonempty(session.nativeId)
        && isTimestamp(session.revision) && session.namespace === spec.sessionNamespace
        && sameWorktree(session.worktree, spec.worktree) && sameRoute(session.route, spec.route)
        && (!source || session.id === source.id && session.nativeId === source.nativeId && session.createdBy === source.createdBy)
        && (spec.intent.kind === 'native_resume' ? session.id === spec.intent.sessionId && source
          : session.createdBy === attempt.id && (source || session.id !== task.sessionId)), 'session_binding');
      return;
    }
    default: throw new Error('event_kind');
  }
}

// Sequence is a producer cursor, not a journal offset. Repeated sequence numbers can disagree.
function receive(execution: Execution, event: AgentEvent, observedAt: EpochMs): Execution {
  const { task, attempt, events = [] } = execution;
  validateEvent(execution, event, observedAt);
  if (execution.evidenceConflict ? events.some(prior => isDeepStrictEqual(prior, event))
    : isDeepStrictEqual(events[event.sequence - 1], event)) return execution;
  const disputed = execution.evidenceConflict || attempt.completion || execution.reservation.status === 'released'
    || execution.exitEvidence?.kind === 'never_started_confirmed' || event.sequence <= attempt.lastSequence;
  if (!disputed) requireState(event.sequence === attempt.lastSequence + 1, 'event_gap');
  const recorded = { ...execution, events: [...events, event] };
  if (disputed) return conflictingEvidence(recorded);
  if (event.kind === 'complete') {
    requireState(attempt.status === 'running' || attempt.status === 'reconcile_required' && execution.launchClaimed,
      'unexpected_completion');
    return { ...recorded, attempt: {
      ...attempt, lastSequence: event.sequence, revision: attempt.revision + 1,
      completion: { sequence: event.sequence, occurredAt: event.occurredAt, observedAt, outcome: event.outcome },
    } };
  }
  requireState(attempt.status === 'running' || attempt.status === 'reconcile_required' && attempt.effectiveRoute
    && sameRoute(attempt.spec.route, attempt.effectiveRoute), 'attempt_not_running');
  return {
    ...recorded,
    attempt: { ...attempt, lastSequence: event.sequence, revision: attempt.revision + 1,
      sessionId: event.kind === 'session' ? event.session.id : attempt.sessionId },
    task: event.kind === 'session' && event.session.id !== task.sessionId
      ? { ...task, sessionId: event.session.id, revision: task.revision + 1 } : task,
  };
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
  const waiting = execution.reservation.status === 'released' ? execution : wait(execution);
  return {
    ...waiting,
    evidenceConflict: true,
    attempt: { ...waiting.attempt, revision: waiting.attempt.revision + 1 },
  };
}

function wait(execution: Execution): Execution {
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
function settle(
  execution: Execution, completion: Completion | null, exit: ExitReceipt | null, observedAt: EpochMs,
  checkpoint?: Checkpoint,
): Execution {
  const { task, reservation } = execution;
  let pending = execution;
  if (exit) {
    const reports = execution.exitReports ?? (execution.exitEvidence ? [execution.exitEvidence] : []);
    if (!reports.some(prior => isDeepStrictEqual(prior, exit))) {
      pending = { ...execution, exitReports: [...reports, exit], exitEvidence: execution.exitEvidence ?? exit,
        attempt: { ...execution.attempt, revision: execution.attempt.revision + 1 } };
    }
    if (pending.exitEvidence?.kind !== exit.kind) pending = conflictingEvidence(pending);
  }
  if (completion) {
    requireState(completion.kind === 'complete', 'event_kind');
    pending = receive(pending, completion, observedAt);
  }
  const { attempt } = pending;
  const neverStarted = pending.exitEvidence?.kind === 'never_started_confirmed';
  if (contradictoryReceipts(pending)) {
    return conflictingEvidence(pending);
  }
  if (reservation.status === 'released' || pending.evidenceConflict) return pending;
  if (!pending.exitEvidence) return wait(pending);

  const outcome = attempt.completion?.outcome;
  // A confirmed process exit can still leave unknown side effects.
  if (!neverStarted && (!outcome || outcome.kind === 'unknown' || !attempt.effectiveRoute
    || !sameRoute(attempt.spec.route, attempt.effectiveRoute))) {
    return wait(pending);
  }

  let status: Task['status'] = 'blocked';
  let checkpointId = task.checkpointId;
  if (outcome?.kind === 'candidate') {
    if ((attempt.spec.intent.kind === 'handoff' && attempt.sessionId === null)
      || outcome.checkpointId === task.checkpointId || !checkpointShape(checkpoint)
      || checkpoint.id !== outcome.checkpointId
      || checkpoint.attemptId !== attempt.id || !sameScope(checkpoint.scope, taskScope(task))
      || !sameWorktree(checkpoint.worktree, attempt.spec.worktree) || checkpoint.diff.base !== attempt.spec.diff.base
      || !checkpoint.diff.head || !checkpoint.diff.digest || !checkpoint.artifactDigest) {
      return wait(pending);
    }
    checkpointId = checkpoint.id;
    status = 'verifying';
  } else if (outcome?.kind === 'failed' && outcome.error.kind === 'quota_limited') {
    const { backend } = attempt.spec.route;
    if (outcome.error.evidence === 'structured' && backend.kind === 'remote'
      && backend.quotaPoolIds.includes(outcome.error.poolId)) status = 'quota_wait';
  }

  return {
    ...pending,
    task: { ...task, status, checkpointId, lastOutcome: outcome ?? { kind: 'interrupted' }, revision: task.revision + 1 },
    attempt: {
      ...attempt, status: status === 'verifying' ? 'succeeded'
        : neverStarted || outcome?.kind === 'interrupted' ? 'interrupted' : 'failed',
      revision: attempt.revision + 1,
    },
    reservation: { ...reservation, status: 'released', revision: reservation.revision + 1 },
  };
}

function reduce(state: Execution, command: EvidenceCommand): Execution {
  switch (command.kind) {
    case 'claim': return claim(state, command.resume);
    case 'running': return running(state, command.receipt);
    case 'recover': return recover(state, command.receipt);
    case 'unpermitted': return unpermitted(state, command.receipt);
    case 'wait': return wait(state);
    case 'event':
      requireState(command.event.kind !== 'complete', 'event_kind');
      return receive(state, command.event, command.observedAt);
    case 'settle':
      requireState(!command.exit || owns(state, command.exit)
        && ['exit_confirmed', 'never_started_confirmed'].includes(command.exit.kind), 'exit_receipt');
      return settle(state, command.completion, command.exit, command.observedAt, command.checkpoint);
    default: throw new Error('unknown_command');
  }
}

function apply(state: Execution, command: EvidenceCommand): Execution {
  const next = reduce(state, command);
  if (next === state) return state;
  const journal = state.journal ?? {
    task: state.task, attemptRevision: state.attempt.revision, reservationRevision: state.reservation.revision, commands: [],
  };
  return { ...next, journal: { ...journal, commands: [...journal.commands, command] } };
}

/** Reconstruct from the reservation on import. On CAS replay only the append against the trusted prior projection. */
export function replayExecution(next: Execution, previous?: Execution): Execution {
  const { journal, attempt, reservation, launchIntent } = next;
  const prior = previous?.journal?.commands ?? [];
  const commands = journal?.commands ?? [];
  requireState(Array.isArray(commands) && prior.length <= commands.length
    && prior.every((entry, i) => isDeepStrictEqual(entry, commands[i])), 'evidence_conflict');
  const task = journal?.task ?? next.task;
  requireState(task.status === 'reserved', 'attempt_transition');
  let state: Execution = previous ?? {
    task,
    ...(next.repairVerification && { repairVerification: next.repairVerification }),
    attempt: { ...attempt, status: 'reserved', revision: journal?.attemptRevision ?? attempt.revision,
      sessionId: null, lastSequence: 0, effectiveRoute: null, completion: null },
    reservation: { ...reservation, status: 'reserved', revision: journal?.reservationRevision ?? reservation.revision },
  };
  if (launchIntent && !state.launchIntent) {
    requireState(state.reservation.status === 'reserved', 'launch_binding');
    state = { ...state, launchIntent };
  }
  for (const command of commands.slice(prior.length)) state = apply(state, command);
  return state;
}

export function markRunning(state: Execution, receipt: LaunchReceipt) {
  return apply(state, { kind: 'running', receipt });
}

export function recordUnpermittedLaunch(state: Execution, receipt: LaunchReceipt | null) {
  return apply(state, { kind: 'unpermitted', receipt });
}

export function recoverLaunchReceipt(state: Execution, receipt: LaunchReceipt) {
  return apply(state, { kind: 'recover', receipt });
}

export function requireReconciliation(state: Execution) {
  return apply(state, { kind: 'wait' });
}

export function recordAgentEvent(state: Execution, event: Exclude<AgentEvent, Completion>, observedAt: EpochMs) {
  return apply(state, { kind: 'event', event, observedAt });
}

export function settleExecution(
  state: Execution, completion: Completion | null, exit: ExitReceipt | null, observedAt: EpochMs, checkpoint?: Checkpoint,
) {
  // An unrelated exit cannot establish termination or enter the journal.
  return apply(state, { kind: 'settle', completion, exit: exit && owns(state, exit) ? exit : null, observedAt,
    ...(checkpoint && { checkpoint }) });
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

// Post-release decisions advance the Task only. They never rewrite an Attempt's release evidence.
export type TaskCommand =
  | { kind: 'requeue'; cause: Parameters<typeof requeueTask>[1] }
  | { kind: 'pause' }
  | { kind: 'exhaust'; checkpoint: Checkpoint; verification: Verification }
  | { kind: 'prepare'; facts: PublicationFacts }
  | { kind: 'draft'; receipt: Parameters<typeof recordDraft>[1] }
  | { kind: 'merged'; receipt: Parameters<typeof recordMerged>[1] };

export function advanceTask(execution: Execution, command: TaskCommand): Task {
  const { task } = execution;
  requireState(execution.reservation.status === 'released' && !execution.evidenceConflict, 'task_not_settled');
  if (command.kind === 'prepare' || command.kind === 'exhaust') {
    const checkpoint = command.kind === 'prepare' ? command.facts.checkpoint : command.checkpoint;
    const release = execution.journal?.commands.at(-1);
    requireState(release?.kind === 'settle' && isDeepStrictEqual(release.checkpoint, checkpoint), 'verification_binding');
  }
  switch (command.kind) {
    case 'requeue': return requeueTask(task, command.cause);
    case 'pause': return pauseQueuedTask(task);
    case 'exhaust': return exhaustRepairs(task, command.checkpoint, command.verification);
    case 'prepare': return preparePublication(task, command.facts);
    case 'draft': return recordDraft(task, command.receipt);
    case 'merged': return recordMerged(task, command.receipt);
    default: throw new Error('unknown_task_command');
  }
}
