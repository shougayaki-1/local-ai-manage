import { isDeepStrictEqual } from 'node:util';
import { sameRoute, sameScope, sameWorktree, taskScope } from './authority.ts';
import { matchesExecution, sameLaunchIntent, validLaunchIntent } from './launch-intent.ts';
import { replayExecution } from './lifecycle.ts';
import type { Execution } from './lifecycle.ts';
import { parseId } from './model.ts';

/** Validate one Attempt against its persisted record inside the caller's write transaction. */
export function assertExecutionUpdate(next: Execution, previous?: Execution): void {
  const { task, attempt, reservation, launchIntent } = next;
  const { spec } = attempt;
  parseId(task.id);
  parseId(attempt.id);
  parseId(reservation.id);
  if (task.attemptId !== attempt.id || task.attemptCount !== attempt.number
    || reservation.taskId !== task.id || reservation.attemptId !== attempt.id || spec.attemptId !== attempt.id
    || spec.reservationId !== reservation.id || !sameScope(spec.scope, taskScope(task))
    || !spec.fence || spec.fence !== reservation.fence || !reservation.ownerEpoch
    || !sameWorktree(spec.worktree, reservation.worktree) || !sameRoute(spec.route, reservation.route)
    || (launchIntent && (!validLaunchIntent(launchIntent) || !matchesExecution(launchIntent, next)))) {
    throw new Error('launch_binding');
  }
  if (previous?.reservation.status === 'reserved' && next.launchClaimed && reservation.status !== 'launching') {
    throw new Error('claim_not_committed');
  }
  if (previous?.launchIntent && (!launchIntent || !sameLaunchIntent(previous.launchIntent, launchIntent))) {
    throw new Error('launch_binding');
  }
  if (!isDeepStrictEqual(replayExecution(next, previous), next)) throw new Error('evidence_conflict');
}
