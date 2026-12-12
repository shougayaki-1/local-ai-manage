import { isDeepStrictEqual } from 'node:util';
import { sameRoute, sameWorktree } from './authority.ts';
import { matchesExecution, sameLaunchIntent, validLaunchIntent } from './launch-intent.ts';
import { contradictoryReceipts, eventOrder } from './lifecycle.ts';
import type { AgentEvent, Execution } from './lifecycle.ts';
import { parseId } from './model.ts';
import type { AttemptStatus, ExitReceipt, LaunchReceipt, ReservationStatus } from './model.ts';

const attemptStates: Record<ReservationStatus, readonly AttemptStatus[]> = {
  reserved: ['reserved'],
  launching: ['launching'],
  active: ['running'],
  reconciling: ['reconcile_required'],
  released: ['succeeded', 'failed', 'interrupted'],
};

const successors: Record<ReservationStatus, readonly ReservationStatus[]> = {
  reserved: ['launching', 'reconciling', 'released'],
  launching: ['active', 'reconciling', 'released'],
  active: ['reconciling', 'released'],
  reconciling: ['released'],
  released: [],
};

function isPrefix<T>(previous: readonly T[], next: readonly T[]): boolean {
  return previous.length <= next.length && previous.every((item, i) => isDeepStrictEqual(item, next[i]));
}

function hasDuplicates<T>(values: readonly T[], from: number): boolean {
  return values.slice(from).some((value, i) => values.slice(0, from + i).some(prior => isDeepStrictEqual(prior, value)));
}

function ownedReceipt(execution: Execution, receipt: LaunchReceipt | ExitReceipt): boolean {
  const { reservation, launchIntent } = execution;
  return receipt.attemptId === reservation.attemptId && receipt.reservationId === reservation.id
    && receipt.workerId === reservation.workerId && receipt.ownerEpoch === reservation.ownerEpoch
    && receipt.fence === reservation.fence
    && (launchIntent ? !!receipt.launchIntent && sameLaunchIntent(receipt.launchIntent, launchIntent)
      : !receipt.launchIntent);
}

/** Validate one Attempt against its persisted record inside the caller's write transaction. */
export function assertExecutionUpdate(next: Execution, previous?: Execution): void {
  const { task, attempt, reservation, launchIntent } = next;
  const { spec } = attempt;
  parseId(task.id);
  parseId(attempt.id);
  parseId(reservation.id);
  if (task.attemptId !== attempt.id || task.attemptCount !== attempt.number
    || reservation.taskId !== task.id || reservation.attemptId !== attempt.id || spec.attemptId !== attempt.id
    || spec.reservationId !== reservation.id || spec.scope.taskId !== task.id || spec.scope.projectId !== task.projectId
    || spec.scope.issueId !== task.issueId || spec.fence !== reservation.fence
    || !sameWorktree(spec.worktree, reservation.worktree) || !sameRoute(spec.route, reservation.route)
    || (launchIntent && (!validLaunchIntent(launchIntent) || !matchesExecution(launchIntent, next)))) {
    throw new Error('launch_binding');
  }
  if (!attemptStates[reservation.status]?.includes(attempt.status)
    || (reservation.status === 'released' && (!next.exitEvidence
      || (next.exitEvidence.kind === 'exit_confirmed' && (!attempt.completion
        || attempt.completion.outcome.kind === 'unknown' || !attempt.effectiveRoute
        || !sameRoute(spec.route, attempt.effectiveRoute)))))) throw new Error('attempt_transition');
  if (previous) {
    const old = previous.reservation;
    if (previous.task.id !== task.id || previous.attempt.id !== attempt.id || previous.attempt.number !== attempt.number
      || !isDeepStrictEqual(previous.attempt.spec, spec)
      || !isDeepStrictEqual({ ...old, status: reservation.status, revision: reservation.revision }, reservation)
      || (previous.launchIntent && (!launchIntent || !sameLaunchIntent(previous.launchIntent, launchIntent)))) {
      throw new Error('launch_binding');
    }
    if ((old.status !== reservation.status && !successors[old.status].includes(reservation.status))
      || old.revision > reservation.revision || previous.attempt.revision > attempt.revision
      || (old.status === 'released' && previous.attempt.status !== attempt.status)) throw new Error('attempt_transition');
    if ((previous.evidenceConflict && !next.evidenceConflict) || (previous.launchClaimed && !next.launchClaimed)
      || (previous.exitEvidence && !isDeepStrictEqual(previous.exitEvidence, next.exitEvidence))
      || (previous.attempt.completion && !isDeepStrictEqual(previous.attempt.completion, attempt.completion))
      || (previous.attempt.effectiveRoute && !isDeepStrictEqual(previous.attempt.effectiveRoute, attempt.effectiveRoute))
      || (previous.attempt.sessionId && previous.attempt.sessionId !== attempt.sessionId)
      || previous.attempt.lastSequence > attempt.lastSequence) throw new Error('evidence_conflict');
  }

  const events = next.events ?? [];
  const launchReports = next.launchReports ?? [];
  const exitReports = next.exitReports ?? (next.exitEvidence ? [next.exitEvidence] : []);
  const priorEvents = previous?.events ?? [];
  const priorLaunchReports = previous?.launchReports ?? [];
  const priorExitReports = previous?.exitReports ?? (previous?.exitEvidence ? [previous.exitEvidence] : []);
  if (!isPrefix(priorEvents, events) || !isPrefix(priorLaunchReports, launchReports) || !isPrefix(priorExitReports, exitReports)
    || hasDuplicates(events, priorEvents.length) || hasDuplicates(launchReports, priorLaunchReports.length)
    || hasDuplicates(exitReports, priorExitReports.length)
    || (previous?.exitReports && !next.exitReports)
    || !isDeepStrictEqual(next.exitEvidence, exitReports[0])
    || launchReports.some(report => report.kind !== 'started' || !ownedReceipt(next, report))
    || exitReports.some(report => (report.kind !== 'exit_confirmed' && report.kind !== 'never_started_confirmed')
      || !ownedReceipt(next, report))) throw new Error('evidence_conflict');

  // Only the accepted prefix advances the cursor. Contradictory reports are append-only.
  const accepted: AgentEvent[] = [];
  let terminal = false;
  const canceled = next.exitEvidence?.kind === 'never_started_confirmed' && reservation.status === 'released';
  let disputed = false;
  for (const event of events) {
    const order = eventOrder(attempt.id, accepted, terminal || canceled, event, event.occurredAt);
    if (order === 'conflict' && next.evidenceConflict === true) {
      disputed = true;
      continue;
    }
    if (disputed || order !== 'next') throw new Error('evidence_conflict');
    accepted.push(event);
    terminal = event.kind === 'complete';
  }
  const saved = attempt.completion;
  const last = accepted.at(-1);
  if (attempt.lastSequence !== accepted.length || terminal !== (saved !== null)
    || (saved && (last?.kind !== 'complete' || saved.sequence !== last.sequence || saved.occurredAt !== last.occurredAt
      || !Number.isSafeInteger(saved.observedAt) || saved.observedAt < last.occurredAt
      || !isDeepStrictEqual(saved.outcome, last.outcome)))
    || (next.evidenceConflict !== true && contradictoryReceipts(next))
    || (next.evidenceConflict && reservation.status !== 'reconciling' && reservation.status !== 'released')
    || (next.evidenceConflict && reservation.status === 'released' && previous && previous.reservation.status !== 'released')
    || (reservation.status === 'active' && !attempt.effectiveRoute)
    || (reservation.status === 'reserved' && (next.launchClaimed || attempt.sessionId !== null))
    || (['reserved', 'launching'].includes(reservation.status)
      && (events.length || launchReports.length || exitReports.length || attempt.effectiveRoute))) throw new Error('evidence_conflict');
}
