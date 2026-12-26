import { isDeepStrictEqual as equal } from 'node:util';
import {
  canHandoff, canResume, isTimestamp, launchBlock, sameDiff, sameRoute, sameScope, sameWorktree, taskScope,
  type DispatchFacts,
} from '../authority.ts';
import { validLaunchIntent, type LaunchIntent } from '../launch-intent.ts';
import { requeueTask, reserveTask, resumeSource, type Execution } from '../lifecycle.ts';
import { parseId, type Checkpoint, type RunSpec, type Session, type Verification } from '../model.ts';
import type { AttemptRelease, Clock } from '../ports.ts';
import { acceptedSeal, confirmed, readBound, type History } from './evidence.ts';

export { reconcileSession, type RecoveryFeed, type RecoveryServices, type Reconciliation } from './evidence.ts';

export type RecoveryRequest = Readonly<{
  previous: LaunchIntent;
  spec: RunSpec;
  /** Locators only. When omitted, read the immediately preceding Attempt. */
  sessionOrigin?: LaunchIntent;
  checkpointOrigin?: LaunchIntent;
}>;

type Reason =
  | { kind: 'human_recovery'; actorId: string }
  | { kind: 'quota_recovered' }
  | { kind: 'repair'; verification: Verification };

export type RecoveryBinding = Readonly<{ previous: LaunchIntent; snapshotRevision: number; spec: RunSpec }>;
/** Trusted local projection, not an Agent or Issue payload. The decision applies to this exact next RunSpec. */
export type RecoveryObservation = Readonly<{
  binding: RecoveryBinding;
  facts: Omit<DispatchFacts, 'now' | 'continuation'>;
  currentPolicyRevision: number;
  observedAt: number;
  validUntil: number;
  evidenceRef: string;
  reason: Reason;
  /** Measured under this version's runtime, not inferred from the previous active status. */
  session?: Session;
  /** Independently verified artifact and working copy. */
  checkpoint?: Checkpoint;
  handoffActorId?: string;
}>;

export type PlanningServices = History & Readonly<{
  clock: Clock;
  /** Synchronous current observation only. Preflight I/O is outside admission. */
  observe(binding: RecoveryBinding): RecoveryObservation | null;
}>;

type Continuation = Exclude<DispatchFacts['continuation'], { kind: 'fresh' }>;
export type RecoveryPlan =
  | { kind: 'hold'; reason: 'binding' | 'unsettled' | 'review' | 'stale' | 'policy' | 'unavailable' }
  | { kind: 'recommend'; binding: RecoveryBinding; attemptRevision: number; continuation: Continuation;
      cause: Reason['kind']; evidenceRef: string };

const present = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0;

function lastSession(e: Execution) {
  // The producer cursor orders reports, not session revisions. A later
  // report must not roll back the launch claim or any earlier observation.
  let saved = resumeSource(e);
  for (const event of e.events ?? []) {
    if (event.kind !== 'session') continue;
    if (saved && event.session.revision < saved.revision) return null;
    saved = event.session;
  }
  return saved;
}

function nativeSource(current: Execution, creator: Execution, spec: RunSpec, observed?: Session): Session | null {
  const saved = lastSession(current);
  const original = creator === current ? saved : lastSession(creator);
  if (!observed || !saved || !original || creator.attempt.id !== saved.createdBy
    || creator.attempt.spec.intent.kind === 'native_resume' || original.status !== 'active'
    || current.task.sessionId !== saved.id || current.attempt.sessionId !== saved.id
    || !equal({ ...original, revision: saved.revision, status: saved.status }, saved)
    || saved.revision < original.revision || !equal({ ...saved, status: 'resumable' }, observed)
    || !canResume(observed, spec)) return null;
  return observed;
}

function source(
  current: Execution, sessionOrigin: Execution, checkpointOrigin: Execution, observed: RecoveryObservation,
): Continuation | null {
  const { spec } = observed.binding;
  const prior = current.attempt.spec;
  const checkpoint = acceptedSeal(checkpointOrigin);
  if (current.task.checkpointId !== null && (!checkpoint || checkpoint.id !== current.task.checkpointId
    || !equal(observed.checkpoint, checkpoint))) return null;
  if (!sameScope(spec.scope, taskScope(current.task)) || !sameWorktree(prior.worktree, spec.worktree)
    || !sameDiff(acceptedSeal(current)?.diff ?? prior.diff, spec.diff)) return null;
  if (spec.intent.kind === 'native_resume') {
    const session = nativeSource(current, sessionOrigin, spec, observed.session);
    return session && sameRoute(prior.route, spec.route) ? { kind: 'native_resume', session } : null;
  }
  if (spec.intent.kind === 'handoff' && present(observed.handoffActorId) && checkpoint
    && checkpoint.id === current.task.checkpointId && canHandoff(checkpoint, spec)) {
    return { kind: 'handoff', authorized: true, checkpoint };
  }
  return null;
}

function requeueBasis(current: Execution, observed: RecoveryObservation) {
  const { task, attempt } = current;
  const { reason, facts, binding: { spec } } = observed;
  const done = attempt.completion;
  if (!done || !equal(done.outcome, task.lastOutcome)) return null;
  const { outcome } = done;
  switch (reason.kind) {
    case 'repair':
      return outcome.kind === 'candidate' && task.status === 'verifying'
        && spec.stage === 'repair' && present(reason.verification.evidenceRef) ? task : null;
    case 'human_recovery':
      // Do not infer permission to retry from generic errors, Safety, auth or billing failures.
      return outcome.kind === 'interrupted' && task.status === 'blocked' && present(reason.actorId)
        && spec.stage === attempt.spec.stage ? requeueTask(task, reason.kind) : null;
    case 'quota_recovered': {
      if (task.status !== 'quota_wait' || outcome.kind !== 'failed' || outcome.error.kind !== 'quota_limited'
        || spec.intent.kind !== 'native_resume' || spec.stage !== attempt.spec.stage
        || facts.backend.kind !== 'remote' || !sameRoute(spec.route, attempt.spec.route)) return null;
      const { poolId, resetsAt } = outcome.error;
      const now = facts.backend.observations.find(o => o.poolId === poolId);
      // The Quota Manager verifies shared gates. Require a newer measurement of the actual exhausted
      // window, never the expiry of a timer or an unspent reservation.
      if (!now || now.status !== 'available' || now.observedAt <= done.observedAt || now.observedAt > observed.observedAt
        || resetsAt !== null && now.observedAt < resetsAt || !Number.isSafeInteger(now.sequence) || now.sequence < 1
        || current.events?.some(event => event.kind === 'quota' && event.observation.poolId === poolId
          && (event.observation.topologyRevision !== now.topologyRevision || event.observation.sequence >= now.sequence))) return null;
      return requeueTask(task, reason.kind);
    }
    default: return null;
  }
}

/** Advisory projection only: reuse Domain predicates rather than implementing a second admission policy.
 * No reservation, repair-budget consumption, requeue or launch is committed here. */
function decide(
  prior: AttemptRelease, sessionOrigin: Execution, checkpointOrigin: Execution, binding: RecoveryBinding,
  observed: RecoveryObservation, now: number,
): RecoveryPlan {
  const { previous, spec } = binding;
  const { facts, reason, observedAt, validUntil } = observed;
  const current = prior.execution;
  if (!equal(binding, observed.binding) || !present(observed.evidenceRef)
    || !isTimestamp(now) || !isTimestamp(observedAt) || !isTimestamp(validUntil) || observedAt > now || now >= validUntil
    || observedAt < (current.attempt.completion?.observedAt ?? Infinity)
    || prior.audit.some(item => item.event.observedAt > observedAt)
    || observed.currentPolicyRevision !== spec.scope.policyRevision) return { kind: 'hold', reason: 'stale' };
  if (facts.ownerEpoch !== previous.ownerEpoch || !present(spec.fence) || spec.fence === previous.fence
    || spec.attemptId === previous.attemptId || spec.reservationId === previous.reservationId
    || !['implement', 'plan', 'repair'].includes(spec.stage) || !present(spec.sessionNamespace)
    || facts.globallyPaused !== false || facts.projectPaused !== false || facts.projectEnabled !== true) {
    return { kind: 'hold', reason: 'policy' };
  }
  parseId(spec.attemptId);
  parseId(spec.reservationId);
  const task = requeueBasis(current, observed);
  if (!task) return { kind: 'hold', reason: 'review' };
  const continuation = source(current, sessionOrigin, checkpointOrigin, observed);
  if (!continuation) return { kind: 'hold', reason: 'binding' };
  const projection = reserveTask(task, {
    id: spec.attemptId, number: task.attemptCount + 1, revision: 0, spec, status: 'reserved',
    sessionId: null, lastSequence: 0, effectiveRoute: null, completion: null,
  }, {
    id: spec.reservationId, taskId: task.id, attemptId: spec.attemptId, workerId: facts.workerId,
    ownerEpoch: facts.ownerEpoch, fence: spec.fence, expiresAt: spec.expiresAt, status: 'reserved',
    route: spec.route, worktree: spec.worktree, revision: 0,
  }, facts, reason.kind === 'repair' ? reason.verification : undefined);
  if (launchBlock(projection.task, projection.attempt, projection.reservation, { ...facts, continuation, now })) {
    return { kind: 'hold', reason: 'policy' };
  }
  return { kind: 'recommend', binding, attemptRevision: prior.revision, continuation,
    cause: reason.kind, evidenceRef: observed.evidenceRef };
}

/** #36 owns any ensuing side effect and must recheck the binding under admission at reservation
 * and again at launch. This result is not a permit and cannot be spent as a Gate receipt. */
export async function planContinuation(services: PlanningServices, request: RecoveryRequest): Promise<RecoveryPlan> {
  try {
    const { deps, journal } = services;
    const { previous, spec, sessionOrigin, checkpointOrigin } = structuredClone(request);
    if (!validLaunchIntent(previous) || !['native_resume', 'handoff'].includes(spec.intent.kind)) {
      return { kind: 'hold', reason: 'binding' };
    }
    const repo = previous.repositoryId;
    return await deps.withAdmission(repo, async (): Promise<RecoveryPlan> => {
      const prior = await readBound(services, previous);
      const snapshot = await deps.store.read(previous.taskId);
      if (!prior || !snapshot || !equal(prior.execution, snapshot.execution)) return { kind: 'hold', reason: 'binding' };
      const origin = async (hint?: LaunchIntent) => {
        if (!hint || equal(hint, previous)) return prior;
        if (!validLaunchIntent(hint) || hint.repositoryId !== repo || hint.taskId !== previous.taskId
          || !sameWorktree(previous.worktree, hint.worktree)) return null;
        const saved = await readBound(services, hint);
        return saved && saved.execution.task.generation === prior.execution.task.generation
          && sameScope(taskScope(saved.execution.task), taskScope(prior.execution.task))
          && saved.execution.attempt.number < prior.execution.attempt.number ? saved : null;
      };
      const creator = await origin(sessionOrigin);
      const producer = await origin(checkpointOrigin);
      if (!creator || !producer || await deps.store.launchBlocked(previous)) return { kind: 'hold', reason: 'unsettled' };

      const gate = deps.gate.status(repo);
      if (!gate.ok || gate.value.owner.engine !== 'v2' || gate.value.owner.epoch !== previous.ownerEpoch
        || gate.value.paused || gate.value.run || gate.value.handoff || gate.value.reviewRequired
        || journal.unresolved(repo).length
        || [...new Set([prior, creator, producer])].some(item => !confirmed(services, item))) {
        return { kind: 'hold', reason: 'unsettled' };
      }
      const binding = { previous, spec, snapshotRevision: snapshot.revision };
      const observed = structuredClone(services.observe(structuredClone(binding)));
      if (!observed) return { kind: 'hold', reason: 'policy' };
      return decide(prior, creator.execution, producer.execution, binding, observed, services.clock.now());
    });
  } catch {
    return { kind: 'hold', reason: 'unavailable' };
  }
}
