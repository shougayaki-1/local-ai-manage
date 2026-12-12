import type {
  Account, AccountIdentity, Agent, Approval, ApprovalTarget, Attempt, AuthProfile, Capability, CapabilityOperation,
  Checkpoint, Diff, EpochMs, MachineCapacity, Provider, QuotaObservation, QuotaPool, Reservation,
  RunRoute, RunSpec, Session, Task, TaskScope, Worktree,
} from './model.ts';

export const sameDiff = (a: Diff, b: Diff) =>
  Boolean(a.base && a.head && a.digest) && a.base === b.base && a.head === b.head && a.digest === b.digest;
export const sameWorktree = (a: Worktree, b: Worktree) =>
  Boolean(a.identity && a.gitCommonDirIdentity)
    && a.identity === b.identity && a.gitCommonDirIdentity === b.gitCommonDirIdentity;
export const sameScope = (a: TaskScope, b: TaskScope) =>
  a.projectId === b.projectId && a.issueId === b.issueId && a.taskId === b.taskId
    && a.policyRevision === b.policyRevision;
export const taskScope = (task: Task): TaskScope =>
  ({ projectId: task.projectId, issueId: task.issueId, taskId: task.id, policyRevision: task.policyRevision });

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && new Set(a).size === a.length && new Set(b).size === b.length
    && a.every(value => b.includes(value));

export function sameRoute(a: RunRoute, b: RunRoute): boolean {
  if (a.agentId !== b.agentId || a.providerId !== b.providerId || a.model !== b.model || a.effort !== b.effort) {
    return false;
  }
  if (a.backend.kind === 'local' && b.backend.kind === 'local') {
    return a.backend.capacityId === b.backend.capacityId && a.backend.modelDigest === b.backend.modelDigest
      && a.backend.effectiveContextTokens === b.backend.effectiveContextTokens;
  }
  if (a.backend.kind === 'remote' && b.backend.kind === 'remote') {
    const p = a.backend.profile;
    const q = b.backend.profile;
    return p.accountId === q.accountId && p.profileId === q.profileId && p.generation === q.generation
      && p.namespace === q.namespace && a.backend.spend === b.backend.spend
      && sameSet(a.backend.quotaPoolIds, b.backend.quotaPoolIds);
  }
  return false;
}

export const isTimestamp = (value: EpochMs) => Number.isSafeInteger(value) && value >= 0;

function isFresh(observedAt: EpochMs, validUntil: EpochMs, now: EpochMs): boolean {
  return isTimestamp(now) && isTimestamp(observedAt) && observedAt <= now
    && isTimestamp(validUntil) && now < validUntil;
}

export function approvalCovers(grant: Approval, scope: TaskScope, target: ApprovalTarget, now: EpochMs): boolean {
  if (grant.status !== 'granted' || !grant.actorId || !sameScope(grant.scope, scope)
    || !isFresh(grant.decidedAt, grant.expiresAt, now)
    || target.operation !== grant.target.operation || target.category !== grant.target.category) {
    return false;
  }
  if (target.operation === 'reevaluate' && grant.target.operation === 'reevaluate') {
    return target.issueDigest === grant.target.issueDigest && Boolean(target.issueDigest);
  }
  if (target.operation === 'reevaluate' || grant.target.operation === 'reevaluate'
    || !sameDiff(target.diff, grant.target.diff)) return false;
  if (target.operation === 'verify' && grant.target.operation === 'verify') {
    return Boolean(target.issueDigest && target.scopeDigest) && target.issueDigest === grant.target.issueDigest
      && target.scopeDigest === grant.target.scopeDigest;
  }
  return true;
}

export function supports(
  capability: Capability, operation: CapabilityOperation, agent: Agent, spec: RunSpec, now: EpochMs,
): boolean {
  return agent.id === spec.route.agentId && agent.availability === 'available'
    && capability.status === 'supported' && capability.evidence === 'runtime'
    && capability.operation === operation && capability.revision === spec.capabilityRevision
    && capability.adapterVersion === agent.adapterVersion && capability.protocolVersion === agent.protocolVersion
    && capability.binaryIdentity === agent.binaryIdentity && sameRoute(capability.route, spec.route)
    && Boolean(capability.evidenceRef) && isFresh(capability.observedAt, capability.validUntil, now);
}

export function canResume(session: Session, spec: RunSpec): boolean {
  return spec.intent.kind === 'native_resume' && session.status === 'resumable'
    && session.id === spec.intent.sessionId && session.taskId === spec.scope.taskId && Boolean(session.nativeId)
    && session.namespace === spec.sessionNamespace && sameWorktree(session.worktree, spec.worktree)
    && sameRoute(session.route, spec.route);
}

export type DispatchControls = Readonly<{
  globallyPaused: boolean;
  projectPaused: boolean;
  projectEnabled: boolean;
}>;

export const dispatchEnabled = (controls: DispatchControls) =>
  !controls.globallyPaused && !controls.projectPaused && controls.projectEnabled;

export type DispatchFacts = DispatchControls & Readonly<{
  now: EpochMs;
  ownerEpoch: string;
  workerId: Reservation['workerId'];
  machineId: MachineCapacity['machineId'];
  approvedRoute: RunRoute;
  agent: Agent;
  provider: Provider;
  capabilities: readonly Capability[];
  observedWorktree: Worktree;
  observedDiff: Diff;
  requiredApprovals: readonly ApprovalTarget[];
  approvals: readonly Approval[];
  continuation:
    | { readonly kind: 'fresh' }
    | { readonly kind: 'native_resume'; readonly session: Session }
    | { readonly kind: 'handoff'; readonly checkpoint: Checkpoint; readonly authorized: boolean };
  backend:
    | { readonly kind: 'remote'; readonly account: Account; readonly profile: AuthProfile; readonly identity: AccountIdentity;
        readonly spendAuthorized: boolean; readonly extraSpendAuthorized: boolean;
        readonly pools: readonly QuotaPool[]; readonly observations: readonly QuotaObservation[] }
    | { readonly kind: 'local'; readonly machine: MachineCapacity; readonly modelDigest: string;
        readonly effectiveContextTokens: number; readonly localOnlyVerified: boolean };
}>;

function backendBlock(spec: RunSpec, facts: DispatchFacts): DispatchBlock | null {
  const { backend } = spec.route;
  const observed = facts.backend;
  if (backend.kind === 'local' && observed.kind === 'local') {
    if (!observed.localOnlyVerified || !backend.modelDigest || backend.modelDigest !== observed.modelDigest
      || !Number.isSafeInteger(backend.effectiveContextTokens) || backend.effectiveContextTokens <= 0
      || backend.effectiveContextTokens !== observed.effectiveContextTokens) return 'local_model';
    return observed.machine.id === backend.capacityId && observed.machine.machineId === facts.machineId
      && observed.machine.status === 'available' && Number.isSafeInteger(observed.machine.localInferenceSlots)
      && observed.machine.localInferenceSlots >= 1 ? null : 'machine_capacity';
  }
  if (backend.kind !== 'remote' || observed.kind !== 'remote') return 'route';
  const { account, profile, identity, spendAuthorized, extraSpendAuthorized, pools, observations } = observed;
  if (account.id !== backend.profile.accountId || account.providerId !== spec.route.providerId
    || account.ownership !== 'verified' || !account.subject || !account.billingScope
    || identity.status !== 'verified' || identity.providerId !== account.providerId
    || identity.subject !== account.subject || identity.billingScope !== account.billingScope
    || profile.id !== backend.profile.profileId || profile.accountId !== account.id || profile.agentId !== spec.route.agentId
    || profile.status !== 'authorized' || profile.generation !== backend.profile.generation
    || !profile.namespace || profile.namespace !== backend.profile.namespace || profile.namespace !== spec.sessionNamespace) {
    return 'identity';
  }
  if (!spendAuthorized || (backend.spend === 'explicit_budget' && !extraSpendAuthorized)) return 'spend';
  if (!backend.quotaPoolIds.length || !sameSet(backend.quotaPoolIds, pools.map(pool => pool.id))
    || !sameSet(backend.quotaPoolIds, observations.map(observation => observation.poolId))) return 'quota';
  for (const pool of pools) {
    const observation = observations.find(value => value.poolId === pool.id);
    if (pool.status !== 'verified' || pool.providerId !== spec.route.providerId || !pool.accountIds.includes(account.id)
      || observation?.status !== 'available' || observation.topologyRevision !== pool.revision
      || !isFresh(observation.observedAt, observation.validUntil, facts.now)) return 'quota';
  }
  return null;
}

export function canHandoff(checkpoint: Checkpoint, spec: RunSpec): boolean {
  return spec.intent.kind === 'handoff' && checkpoint.id === spec.intent.checkpointId && checkpoint.status === 'sealed'
    && sameScope(checkpoint.scope, spec.scope) && sameDiff(checkpoint.diff, spec.diff)
    && sameWorktree(checkpoint.worktree, spec.worktree);
}

function validContinuation(task: Task, spec: RunSpec, facts: DispatchFacts): boolean {
  const { continuation } = facts;
  if (continuation.kind === 'fresh') return spec.intent.kind === 'fresh' && task.checkpointId === null && task.sessionId === null;
  if (continuation.kind === 'native_resume') {
    return task.sessionId === continuation.session.id && canResume(continuation.session, spec) && facts.capabilities.some(value =>
      supports(value, 'native_resume', facts.agent, spec, facts.now));
  }
  const checkpoint = continuation.checkpoint;
  return continuation.authorized && checkpoint.id === task.checkpointId && canHandoff(checkpoint, spec);
}

export type DispatchBlock = 'dispatch_paused' | 'reservation' | 'worktree' | 'approval' | 'route'
  | 'capability' | 'identity' | 'spend' | 'quota' | 'machine_capacity' | 'local_model' | 'continuation';

/** Current facts come from trusted policy, storage and supervisor ports at the launch boundary. */
export function launchBlock(task: Task, attempt: Attempt, reservation: Reservation, facts: DispatchFacts): DispatchBlock | null {
  const { spec } = attempt;
  if (!dispatchEnabled(facts)) return 'dispatch_paused';
  const beforeLaunch = (attempt.status === 'reserved' && reservation.status === 'reserved')
    || (attempt.status === 'launching' && reservation.status === 'launching');
  if (spec.version !== 1 || task.status !== 'reserved' || task.attemptId !== attempt.id || !beforeLaunch
    || attempt.id !== spec.attemptId || reservation.attemptId !== attempt.id || reservation.taskId !== task.id
    || reservation.id !== spec.reservationId || !spec.fence || reservation.fence !== spec.fence
    || reservation.ownerEpoch !== facts.ownerEpoch || reservation.workerId !== facts.workerId
    || !sameScope(taskScope(task), spec.scope) || !isTimestamp(facts.now)
    || !isTimestamp(reservation.expiresAt) || facts.now >= reservation.expiresAt
    || !isTimestamp(spec.expiresAt) || facts.now >= spec.expiresAt
    || !Number.isSafeInteger(spec.maxInputBytes) || spec.maxInputBytes < 1) return 'reservation';
  if (!sameWorktree(spec.worktree, reservation.worktree) || !sameWorktree(spec.worktree, facts.observedWorktree)
    || !sameDiff(spec.diff, facts.observedDiff)) return 'worktree';
  if (!sameRoute(spec.route, reservation.route) || !sameRoute(spec.route, facts.approvedRoute)
    || !facts.provider.enabled || facts.provider.id !== spec.route.providerId
    || facts.provider.kind !== spec.route.backend.kind) return 'route';
  if (facts.requiredApprovals.some(target =>
    target.operation !== 'implement' || !sameDiff(target.diff, facts.observedDiff)
    || !facts.approvals.some(grant => approvalCovers(grant, spec.scope, target, facts.now)))) return 'approval';
  if (!facts.capabilities.some(value => supports(value, 'execute', facts.agent, spec, facts.now))) return 'capability';
  const blocked = backendBlock(spec, facts);
  if (blocked) return blocked;
  return validContinuation(task, spec, facts) ? null : 'continuation';
}
