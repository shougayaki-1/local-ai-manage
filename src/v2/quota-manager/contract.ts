import { isDeepStrictEqual } from 'node:util';
import { isTimestamp, sameRoute, sameWorktree } from '../authority.ts';
import type { DispatchFacts } from '../authority.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { validLaunchIntent } from '../launch-intent.ts';
import { parseId } from '../model.ts';
import type { AgentError, Id, QuotaObservation, QuotaPool, RunRoute, RunSpec } from '../model.ts';

export const issue61OneShot = 'issue61_local_one_shot' as const;
export type QuotaRoutePolicy = Readonly<{
  route: RunRoute; maxCostMicros: number; capacityMode?: typeof issue61OneShot;
}>;
export type QuotaPolicy = Readonly<{
  /** Without a verified model restriction the pool applies to every member's models. */
  pools: readonly (QuotaPool & { readonly models?: readonly string[] })[];
  routes: readonly QuotaRoutePolicy[];
  budgets: readonly Readonly<{
    providerId: Id<'provider'>; billingScope: string; accountIds: readonly Id<'account'>[];
    capMicros: number; spentMicros: number; extraSpendAuthorized?: boolean;
  }>[];
}>;

export type QuotaSample = Readonly<{
  observation: QuotaObservation;
  /** Absolute remaining run units for the physical pool as of observation.observedAt.
   * Only trusted, inclusive measurements may credit past uses; cached/uncertain ⇒ null. */
  remaining: number | null;
  source: 'official' | 'verified_admin';
}>;

export type QuotaPreparation = Readonly<{
  repositoryId: string; workerId: Id<'worker'>; ownerEpoch: string;
  spec: RunSpec; billingScope: string;
}>;
export type QuotaRequest = Readonly<{ intent: LaunchIntent; spec: RunSpec; billingScope: string }>;
export type QuotaFacts = Pick<Extract<DispatchFacts['backend'], { kind: 'remote' }>,
  'pools' | 'observations' | 'spendAuthorized' | 'extraSpendAuthorized'>;
export type BlockReason = 'binding' | 'expired' | 'spend' | 'topology' | 'stale' | 'unavailable'
  | 'observation_mismatch' | 'capacity_unknown' | 'capacity' | 'conflict' | 'circuit_open' | 'unmeasured'
  | 'pending' | 'settled' | 'clock' | 'route_change' | AgentError['kind'];
export type Blocked = Readonly<{ kind: 'blocked'; reason: BlockReason; retryAt: number | null }>;

export function blocked(reason: BlockReason, retryAt: number | null = null): Blocked {
  return { kind: 'blocked', reason, retryAt };
}

export function requireQuota(condition: unknown, code = 'quota_policy'): asserts condition {
  if (!condition) throw new Error(code);
}

function only(value: object, fields: string) {
  requireQuota(isDeepStrictEqual(Object.keys(value).sort(), fields.split(' ').sort()), 'quota_fields');
}

function label(value: string) {
  return typeof value === 'string' && !!value.trim() && value === value.trim() && !value.includes('\0');
}

function uniqueIds(ids: readonly string[]) {
  return Array.isArray(ids) && !!ids.length && new Set(ids.map(id => parseId(id))).size === ids.length;
}

function remote(route: RunRoute) {
  only(route, 'agentId providerId model effort backend');
  const { backend } = route;
  requireQuota(backend.kind === 'remote' && parseId(route.agentId) && parseId(route.providerId)
    && label(route.model) && (route.effort === null || label(route.effort)), 'quota_route');
  only(backend, 'kind profile quotaPoolIds spend');
  only(backend.profile, 'profileId accountId generation namespace');
  requireQuota(parseId(backend.profile.accountId) && parseId(backend.profile.profileId)
    && isTimestamp(backend.profile.generation) && label(backend.profile.namespace)
    && uniqueIds(backend.quotaPoolIds) && ['included_only', 'explicit_budget'].includes(backend.spend), 'quota_route');
  return backend;
}

const normalized = (value: string) => value.normalize('NFKC').trim().toLowerCase();

export function validatePolicy(policy: QuotaPolicy) {
  only(policy, 'pools routes budgets');
  requireQuota([policy.pools, policy.routes, policy.budgets].every(Array.isArray)
    && policy.routes.length && uniqueIds(policy.pools.map(pool => pool.id)));
  const physical = new Set<string>();
  for (const pool of policy.pools) {
    only(pool, 'id providerId owner externalPoolId scope window accountIds status revision'
      + (pool.models === undefined ? '' : ' models'));
    const tuple = [pool.owner, pool.externalPoolId, pool.scope, pool.window];
    requireQuota(parseId(pool.providerId) && tuple.every(label) && uniqueIds(pool.accountIds)
      && isTimestamp(pool.revision) && ['verified', 'disabled', 'unknown'].includes(pool.status)
      && (pool.models === undefined || Array.isArray(pool.models) && pool.models.length && pool.models.every(label)));
    const key = JSON.stringify([pool.providerId, ...tuple.map(normalized)]);
    requireQuota(!physical.has(key), 'pool_alias');
    physical.add(key);
  }
  const budgets = new Set<string>();
  const billed = new Set<string>();
  for (const b of policy.budgets) {
    only(b, 'providerId billingScope accountIds capMicros spentMicros'
      + (b.extraSpendAuthorized === undefined ? '' : ' extraSpendAuthorized'));
    const key = JSON.stringify([parseId(b.providerId), normalized(b.billingScope)]);
    requireQuota(label(b.billingScope) && uniqueIds(b.accountIds) && !budgets.has(key)
      && isTimestamp(b.capMicros) && isTimestamp(b.spentMicros)
      && (b.extraSpendAuthorized === undefined || typeof b.extraSpendAuthorized === 'boolean'), 'budget_binding');
    budgets.add(key);
    for (const id of b.accountIds) {
      requireQuota(!billed.has(id), 'billing_alias');
      billed.add(id);
    }
  }
  const routes: RunRoute[] = [];
  for (const entry of policy.routes) {
    only(entry, 'route maxCostMicros' + (Object.hasOwn(entry, 'capacityMode') ? ' capacityMode' : ''));
    const { route, maxCostMicros } = entry;
    const isolated = entry.capacityMode === issue61OneShot;
    requireQuota(!Object.hasOwn(entry, 'capacityMode') || isolated, 'quota_capacity_mode');
    const backend = remote(route);
    const applicable = policy.pools.filter(p =>
      p.providerId === route.providerId && p.accountIds.includes(backend.profile.accountId)
      && (!p.models || p.models.includes(route.model)));
    requireQuota(applicable.length === backend.quotaPoolIds.length
      && applicable.every(p => backend.quotaPoolIds.includes(p.id)), 'incomplete_topology');
    requireQuota(isTimestamp(maxCostMicros) && (backend.spend === 'included_only' ? maxCostMicros === 0 : maxCostMicros > 0)
      && policy.budgets.some(b => b.providerId === route.providerId
        && b.accountIds.includes(backend.profile.accountId)), 'budget_binding');
    if (isolated) {
      requireQuota(backend.spend === 'included_only' && maxCostMicros === 0 && availableLocalLane(policy, route),
        'quota_local_pilot_policy');
    }
    requireQuota(!routes.some(other => sameRoute(other, route)), 'duplicate_route');
    routes.push(route);
  }
}

// The special lane owns the entire topology and zero budget. Such policy
// cannot coexist with an ordinary task sharing pools in a Scheduler DB.
function availableLocalLane(policy: QuotaPolicy, route: RunRoute) {
  const backend = remote(route);
  const billing = policy.budgets[0];
  return policy.routes.length === 1 && policy.budgets.length === 1
    && billing?.providerId === route.providerId && isDeepStrictEqual(billing.accountIds, [backend.profile.accountId])
    && billing.capMicros === 0 && billing.spentMicros === 0 && billing.extraSpendAuthorized !== true
    && policy.pools.length === 2 && policy.pools.every(pool => pool.providerId === route.providerId
      && isDeepStrictEqual(pool.accountIds, [backend.profile.accountId]))
    && policy.pools.some(pool => pool.window === 'short') && policy.pools.some(pool => pool.window === 'week');
}

/** Persist only a bounded execution contract, never a prompt, backend response or credential. */
export function validatePreparation(pre: QuotaPreparation) {
  only(pre, 'repositoryId workerId ownerEpoch spec billingScope');
  const { spec } = pre;
  only(spec, 'version scope attemptId reservationId fence route capabilityRevision worktree diff sessionNamespace intent stage expiresAt maxInputBytes');
  only(spec.worktree, 'identity gitCommonDirIdentity');
  only(spec.diff, 'base head digest');
  only(spec.scope, 'projectId issueId taskId policyRevision');
  const { profile } = remote(spec.route);
  requireQuota(typeof pre.repositoryId === 'string' && /^[1-9][0-9]*$/.test(pre.repositoryId)
    && parseId(pre.workerId) && label(pre.ownerEpoch) && label(pre.billingScope)
    && spec.version === 1 && parseId(spec.reservationId) && parseId(spec.attemptId)
    && parseId(spec.scope.taskId) && parseId(spec.scope.projectId) && parseId(spec.scope.issueId)
    && isTimestamp(spec.scope.policyRevision) && isTimestamp(spec.capabilityRevision)
    && isTimestamp(spec.expiresAt) && isTimestamp(spec.maxInputBytes) && spec.maxInputBytes > 0
    && profile.namespace === spec.sessionNamespace && ['plan','implement','repair'].includes(spec.stage)
    && [spec.fence, spec.worktree.identity, spec.worktree.gitCommonDirIdentity, spec.diff.base,
      spec.diff.head, spec.diff.digest].every(label), 'quota_binding');
  const intent = spec.intent;
  if (intent.kind === 'native_resume') {
    only(intent, 'kind sessionId');
    parseId(intent.sessionId);
  } else if (intent.kind === 'handoff') {
    only(intent, 'kind checkpointId');
    parseId(intent.checkpointId);
  } else {
    only(intent, 'kind');
    requireQuota(intent.kind === 'fresh', 'quota_binding');
  }
}

export function preparation({ intent, spec, billingScope }: QuotaRequest): QuotaPreparation {
  only(intent, 'repositoryId engine gateRunId taskId worktree reservationId attemptId workerId ownerEpoch fence');
  only(intent.worktree, 'identity gitCommonDirIdentity');
  requireQuota(validLaunchIntent(intent) && label(intent.gateRunId) && intent.taskId === spec.scope.taskId
    && intent.reservationId === spec.reservationId && intent.attemptId === spec.attemptId && intent.fence === spec.fence
    && sameWorktree(spec.worktree, intent.worktree), 'quota_binding');
  const { repositoryId, workerId, ownerEpoch } = intent;
  return { repositoryId, workerId, ownerEpoch, spec, billingScope };
}

export function validateSample(sample: QuotaSample) {
  only(sample, 'observation remaining source');
  const { observation: o, remaining, source } = sample;
  only(o, 'poolId topologyRevision sequence observedAt validUntil status' + (o.status === 'limited' ? ' resetsAt' : ''));
  requireQuota(['official', 'verified_admin'].includes(source) && parseId(o.poolId)
    && ['available', 'unknown', 'unavailable', 'limited'].includes(o.status)
    && (remaining === null || o.status === 'available' && isTimestamp(remaining))
    && (o.status !== 'limited' || o.resetsAt === null || isTimestamp(o.resetsAt)), 'quota_sample');
}
