import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp, sameDiff, sameRoute, sameWorktree, type DispatchFacts } from '../authority.ts';
import { validLaunchIntent } from '../launch-intent.ts';
import { requeueTask } from '../lifecycle.ts';
import type { RunSpec } from '../model.ts';
import { copyData } from '../project-registry/policy.ts';
import { planContinuation, type RecoveryBinding } from '../session-recovery/index.ts';
import { confirmed, readBound, type History } from '../session-recovery/evidence.ts';
import { ensure, initial, installed } from './allocation.ts';
import { compose, evaluate, type Context } from './authority.ts';
import type { RecoveryDecision, Ticket } from './ports.ts';

export type Basis = Readonly<{
  decision: RecoveryDecision;
  attemptRevision: number;
  continuation: DispatchFacts['continuation'];
}>;

function observe(ctx: Context, binding: RecoveryBinding) {
  const decision = copyData(ctx.services.recovery?.(structuredClone(binding)) ?? null);
  ensure(decision && equal(binding, decision.binding) && decision.currentPolicyRevision === binding.spec.scope.policyRevision
    && typeof decision.evidenceRef === 'string' && decision.evidenceRef.trim()
    && isTimestamp(decision.observedAt) && isTimestamp(decision.validUntil), 'recovery_evidence');
  return decision;
}

export function recheck(ctx: Context, basis: Basis | undefined, now: number) {
  if (!basis) return;
  const { decision } = basis;
  ensure(equal(observe(ctx, decision.binding), decision)
    && decision.observedAt <= now && now < decision.validUntil, 'recovery_changed');
}

// #37 plans continuations under its own lane. It receives real pre-hold
// projections, not a synthetic "available" or the result of a reservation.
export async function plan(ctx: Context, history: History, ticket: Ticket): Promise<Basis | undefined> {
  if (!ticket.previous || ticket.spec.intent.kind === 'fresh') return;
  let decision: RecoveryDecision | undefined;
  const { previous, sessionOrigin, checkpointOrigin, spec } = ticket;
  const result = await planContinuation({
    ...history, clock: ctx.services.clock,
    observe(binding) {
      decision = observe(ctx, binding);
      const facts = evaluate(ctx, 'scheduler', inside => compose(inside, spec, { phase: 'preview' }, { kind: 'fresh' }));
      return { ...decision, facts };
    },
  }, { previous, spec, sessionOrigin, checkpointOrigin });
  ensure(result.kind === 'recommend' && decision && result.cause === decision.reason.kind, 'recovery_denied');
  return { decision, continuation: result.continuation, attemptRevision: result.attemptRevision };
}

// No previous session/checkpoint exists: #37 has nothing to resume.
// Only an explicitly attested human retry after interruption, or a newer
// *measured* same-window recovery after an actual quota stop, can requeue.
function fresh(prior: NonNullable<Awaited<ReturnType<typeof readBound>>>, spec: RunSpec, decision: RecoveryDecision,
  facts: DispatchFacts) {
  const { task, attempt, events } = prior.execution;
  const { reason } = decision;
  const outcome = attempt.completion?.outcome;
  ensure(!task.sessionId && !task.checkpointId && !decision.session && !decision.checkpoint
    && spec.stage === attempt.spec.stage && spec.stage !== 'repair'
    && sameDiff(spec.diff, attempt.spec.diff) && sameWorktree(spec.worktree, attempt.spec.worktree)
    && sameRoute(spec.route, attempt.spec.route), 'recovery_binding');
  if (reason.kind === 'human_recovery') {
    ensure(typeof reason.actorId === 'string' && reason.actorId.trim() && task.status === 'blocked'
      && task.lastOutcome?.kind === 'interrupted'
      && (outcome?.kind === 'interrupted' || prior.execution.exitEvidence?.kind === 'never_started_confirmed'),
    'human_recovery');
    return;
  }
  ensure(reason.kind === 'quota_recovered' && task.status === 'quota_wait' && outcome?.kind === 'failed'
    && outcome.error.kind === 'quota_limited' && facts.backend.kind === 'remote', 'quota_evidence');
  const { poolId, resetsAt } = outcome.error;
  const latest = facts.backend.observations.find(o => o.poolId === poolId);
  ensure(latest?.status === 'available' && latest.observedAt > attempt.completion!.observedAt
    && latest.observedAt <= decision.observedAt && (resetsAt === null || latest.observedAt >= resetsAt)
    && !events?.some(e => e.kind === 'quota' && e.observation.poolId === poolId
      && (e.observation.sequence >= latest.sequence || e.observation.topologyRevision !== latest.topologyRevision)),
  'quota_evidence');
}

// Must be called under the very same repo lane as the subsequent atomic CAS.
export async function source(ctx: Context, history: History, ticket: Ticket, proposal: Basis | undefined) {
  const { previous, spec } = ticket;
  const snapshot = await history.deps.store.read(spec.scope.taskId);
  if (!snapshot) {
    ensure(!previous, 'missing_history');
    return { task: initial(ticket.task, spec), expected: 0, basis: undefined };
  }
  ensure(!ticket.task && previous && validLaunchIntent(previous) && previous.taskId === spec.scope.taskId
    && previous.attemptId !== spec.attemptId && previous.reservationId !== spec.reservationId
    && previous.fence !== spec.fence && !installed(ctx.system.db, previous, false), 'recovery_required');
  const prior = await readBound(history, previous);
  ensure(prior && equal(snapshot.execution, prior.execution) && confirmed(history, prior)
    && !await history.deps.store.launchBlocked(previous) && !history.journal.unresolved(previous.repositoryId).length,
  'recovery_unsettled');
  const binding = { spec, previous, snapshotRevision: snapshot.revision };
  const decision = observe(ctx, binding);
  ensure(prior.audit.every(row => row.event.observedAt <= decision.observedAt)
    && decision.observedAt >= (prior.execution.attempt.completion?.observedAt ?? 0), 'recovery_stale');
  let basis: Basis;
  if (spec.intent.kind === 'fresh') {
    const facts = evaluate(ctx, 'scheduler', inside => compose(inside, spec, { phase: 'preview' }, { kind: 'fresh' }));
    fresh(prior, spec, decision, facts);
    basis = { decision, attemptRevision: prior.revision, continuation: { kind: 'fresh' } };
  } else {
    ensure(proposal && equal(proposal.decision, decision) && proposal.attemptRevision === prior.revision,
      'recovery_stale');
    basis = proposal;
  }
  const task = prior.execution.task;
  const cause = decision.reason.kind;
  return { task: cause === 'repair' ? task : requeueTask(task, cause), expected: snapshot.revision, basis };
}
