import { sameWorktree } from './authority.ts';
import type { Execution } from './lifecycle.ts';
import type { ExecutionOwner, Id, Worktree } from './model.ts';

/** A v2 execution intent shared by the Ownership Gate and Domain stores. */
export type LaunchIntent = ExecutionOwner & Readonly<{
  repositoryId: string;
  engine: 'v2';
  gateRunId: string;
  taskId: Id<'task'>;
  worktree: Worktree;
}>;

export function validLaunchIntent(intent: LaunchIntent): boolean {
  return !!intent && intent.engine === 'v2' && typeof intent.repositoryId === 'string' && /^[1-9][0-9]*$/.test(intent.repositoryId)
    && [intent.gateRunId, intent.taskId, intent.attemptId, intent.reservationId, intent.workerId,
      intent.ownerEpoch, intent.fence, intent.worktree?.identity, intent.worktree?.gitCommonDirIdentity]
      .every(value => typeof value === 'string' && value.length > 0);
}

export function sameLaunchIntent(a: LaunchIntent, b: LaunchIntent): boolean {
  return a.repositoryId === b.repositoryId && a.engine === b.engine && a.gateRunId === b.gateRunId
    && a.taskId === b.taskId && a.attemptId === b.attemptId && a.reservationId === b.reservationId
    && a.workerId === b.workerId && a.ownerEpoch === b.ownerEpoch && a.fence === b.fence
    && sameWorktree(a.worktree, b.worktree);
}

export function matchesExecution(intent: LaunchIntent, { task, attempt, reservation }: Execution): boolean {
  return intent.taskId === task.id && intent.taskId === reservation.taskId && intent.taskId === attempt.spec.scope.taskId
    && intent.attemptId === task.attemptId && intent.attemptId === attempt.id && intent.attemptId === reservation.attemptId
    && intent.reservationId === reservation.id && intent.workerId === reservation.workerId
    && intent.ownerEpoch === reservation.ownerEpoch && intent.fence === reservation.fence
    && sameWorktree(intent.worktree, reservation.worktree) && sameWorktree(intent.worktree, attempt.spec.worktree);
}
