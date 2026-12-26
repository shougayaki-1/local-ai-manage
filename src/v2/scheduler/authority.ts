import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp, sameRoute, type DispatchFacts } from '../authority.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { parseId, type QuotaObservation, type RunSpec } from '../model.ts';
import { copyData } from '../project-registry/policy.ts';
import type { QuotaManager, QuotaPreparation } from '../quota-manager/index.ts';
import { acceptQuotaObservation } from '../observations.ts';
import { validateSample } from '../quota-manager/contract.ts';
import { participate, transaction, type SchedulerDatabase } from '../sqlite/database.ts';
import type { Delivery } from '../supervisor/ports.ts';
import { currentControls, ensure, Held, installed } from './allocation.ts';
import type { Policy, Runtime, Services } from './ports.ts';

export type Context = Readonly<{
  system: SchedulerDatabase;
  quota: QuotaManager;
  services: Services;
  policy: Policy;
  learned?: QuotaObservation[];
}>;

// A void callback can still return a boolean or Promise in TypeScript.
// This writer cannot wait for an asynchronous permission decision.
export function requireControlPermit(permit: () => void) {
  const result: unknown = permit();
  if (result instanceof Promise) void result.catch(() => {});
  ensure(result === undefined, 'permission_changed');
}

export function repository(policy: Policy, spec: RunSpec) {
  const repo = policy.repositories.find(r => r.projectId === spec.scope.projectId);
  ensure(repo, 'repository');
  return repo;
}

function runtime(ctx: Context, spec: RunSpec): Runtime {
  const runtime = copyData(ctx.services.runtime(structuredClone(spec)));
  ensure(runtime && ctx.policy.machineId === runtime.machineId
    && runtime.ownerEpoch === repository(ctx.policy, spec).ownerEpoch
    && runtime.agent.id === spec.route.agentId && runtime.provider.id === spec.route.providerId, 'runtime');
  parseId(runtime.workerId);
  return runtime;
}

function account(ctx: Context, spec: RunSpec, rt: Runtime) {
  const { backend } = spec.route;
  if (backend.kind !== 'remote') return null;
  const state = ctx.services.accounts.forDispatch(structuredClone(spec.route), structuredClone(rt.agent));
  ensure(state.account.id === backend.profile.accountId && state.account.providerId === spec.route.providerId
    && state.profile.id === backend.profile.profileId && state.profile.generation === backend.profile.generation
    && state.profile.namespace === backend.profile.namespace && state.profile.agentId === spec.route.agentId,
  'account_binding');
  for (const o of state.observations) {
    ensure(backend.quotaPoolIds.includes(o.poolId) && ctx.policy.quota?.pools.some(pool =>
      pool.id === o.poolId && pool.providerId === spec.route.providerId && pool.accountIds.includes(state.account.id)),
    'account_binding');
    ctx.learned?.push(structuredClone(o));
  }
  return state;
}

// A denial rolls back *all* allocation effects, not what we just learned
// about a shared window. Reapply every independently sourced status-only
// reading under the SAME writer, including a changed final revocation read.
// No other connection can reserve in between. Never issue a positive credit.
export function evaluate<T>(ctx: Context, role: 'scheduler' | 'authorization', operation: (inside: Context) => T): T {
  const { db } = ctx.system;
  const result = participate(db, role, () => {
    const learned: QuotaObservation[] = [];
    db.exec('SAVEPOINT proposal');
    try {
      const value = operation({ ...ctx, learned });
      if (value instanceof Promise) throw new Error('async_proposal');
      db.exec('RELEASE proposal');
      return { ok: true as const, value };
    } catch (error) {
      if (!db.isTransaction) throw error;
      db.exec('ROLLBACK TO proposal; RELEASE proposal');
      for (const observation of learned) ctx.quota.report(observation);
      return { ok: false as const, error };
    }
  });
  if (!result.ok) throw result.error;
  return result.value;
}

export function received(ctx: Context, intent: LaunchIntent, item: Delivery) {
  const { report, observedAt } = item;
  if (report.kind !== 'quota' || report.attemptId !== intent.attemptId || report.version !== 1
    || !Number.isSafeInteger(report.sequence) || report.sequence < 1 || !isTimestamp(report.occurredAt)
    || report.occurredAt > observedAt) return;
  installed(ctx.system.db, intent, false);
  const o = report.observation;
  try {
    validateSample({ observation: o, remaining: null, source: 'official' });
    if (!acceptQuotaObservation(null, o, observedAt)) return;
  } catch { return; } // Malformed evidence is kept for Domain review, not granted authority.
  const row = ctx.system.db.prepare(`SELECT h.binding FROM holds h JOIN units u USING(reservation)
    WHERE h.reservation=? AND h.attempt=? AND h.run=? AND h.repo=? AND u.pool=?`)
    .get(intent.reservationId, intent.attemptId, intent.gateRunId, intent.repositoryId, o.poolId);
  if (!row) return;
  const pre = JSON.parse(String(row.binding)) as QuotaPreparation;
  ensure(pre.ownerEpoch === intent.ownerEpoch && pre.workerId === intent.workerId && pre.spec.fence === intent.fence
    && pre.spec.scope.taskId === intent.taskId && pre.spec.attemptId === intent.attemptId, 'quota_binding');
  ctx.quota.report(o);
}

// Persist negative/status-only measurements *before* reservation. Losing a
// slot or rejecting a route later must not roll back the shared warning.
export function projectObservations(ctx: Context, spec: RunSpec) {
  const observed = account(ctx, spec, runtime(ctx, spec));
  if (!observed) return;
  ctx.system.write(() => {
    for (const sample of observed.observations) ctx.quota.report(sample);
  });
}

export function preparation(ctx: Context, spec: RunSpec) {
  const rt = runtime(ctx, spec);
  const verified = account(ctx, spec, rt);
  const repo = repository(ctx.policy, spec);
  const binding: QuotaPreparation | null = verified ? {
    repositoryId: repo.id, spec, workerId: rt.workerId, ownerEpoch: repo.ownerEpoch,
    billingScope: verified.account.billingScope,
  } : null;
  return { rt, verified, repo, binding };
}

// A warning cannot be hidden by the sender's failed Domain transition.
// Only the exact normal completion, already folded into the ledger, goes
// through its reset policy. A different, late failure remains quarantined.
// Use the originating hold and *its* units, never a pool supplied by a peer.
export function* retainedWarnings(db: DatabaseSync) {
  const rows = db.prepare(`SELECT d.payload,d.attempt,h.state,h.budget,
    json_extract(c.payload,'$.value.execution.attempt.completion') AS completion,
    EXISTS (SELECT 1 FROM units u WHERE u.reservation=h.reservation
      AND u.pool=json_extract(d.payload,'$.report.outcome.error.poolId')) AS member
    FROM deliveries d INDEXED BY dispatch_warnings JOIN holds h ON d.attempt=h.attempt
    JOIN attempts a ON a.id=h.attempt JOIN changes c ON c.id=a.head
    WHERE json_extract(d.payload,'$.report.outcome.error.kind') IN ('quota_limited','billing_blocked')
    ORDER BY d.position`).all();
  for (const row of rows) {
    const { report, observedAt } = JSON.parse(String(row.payload)) as Delivery;
    if (report.kind !== 'complete' || report.attemptId !== row.attempt || report.version !== 1
      || !Number.isSafeInteger(report.sequence) || report.sequence < 1 || !isTimestamp(report.occurredAt)
      || report.occurredAt > observedAt || report.outcome?.kind !== 'failed') continue;
    const failure = report.outcome.error;
    if (typeof failure.diagnosticRef !== 'string' || !failure.diagnosticRef.trim()) continue;
    if (row.state !== 'held' && row.completion) {
      const current = JSON.parse(String(row.completion));
      if (report.sequence === current.sequence && report.occurredAt === current.occurredAt
        && equal(report.outcome, current.outcome)) continue;
    }
    if (failure.kind === 'billing_blocked' && ['structured', 'versioned_diagnostic', 'unknown'].includes(failure.evidence)) {
      yield { kind: failure.kind, budget: String(row.budget) } as const;
    }
    if (failure.kind === 'quota_limited' && row.member && failure.evidence === 'structured'
      && (failure.resetsAt === null || isTimestamp(failure.resetsAt))) {
      yield { kind: failure.kind, poolId: failure.poolId, retryAt: failure.resetsAt } as const;
    }
  }
}

function signals(ctx: Context, pre: QuotaPreparation) {
  const { route } = pre.spec;
  const { backend } = route;
  if (backend.kind !== 'remote') throw new Held('route');
  const billing = JSON.stringify([route.providerId, pre.billingScope]);
  for (const warning of retainedWarnings(ctx.system.db)) {
    if (warning.kind === 'billing_blocked' && warning.budget === billing) throw new Held('billing_blocked');
    if (warning.kind === 'quota_limited' && backend.quotaPoolIds.includes(warning.poolId)) {
      throw new Held('quota_limited', warning.retryAt);
    }
  }
}

export function prepare(ctx: Context, state: ReturnType<typeof preparation>) {
  const { binding, verified } = state;
  if (!binding || !verified) return;
  signals(ctx, binding);
  const result = ctx.quota.prepare(binding, verified.observations);
  if (result.kind === 'blocked') throw new Held(result.reason, result.retryAt);
  ensure(!result.replay, 'pending');
}

type Stage = { phase: 'preview' } | { phase: 'bind' | 'launch' | 'edge'; intent: LaunchIntent };

function resources(ctx: Context, spec: RunSpec, stage: Stage, state: ReturnType<typeof preparation>): DispatchFacts['backend'] {
  const { verified, binding, rt, repo } = state;
  const { system, quota } = ctx;
  currentControls(system.db, repo.id);
  if (stage.phase !== 'preview') {
    const { intent } = stage;
    ensure(intent.ownerEpoch === rt.ownerEpoch && intent.workerId === rt.workerId
      && intent.repositoryId === repo.id, 'launch_binding');
    if (stage.phase !== 'bind') installed(system.db, intent);
  }
  if (!binding || !verified) {
    ensure(rt.local?.kind === 'local' && spec.route.backend.kind === 'local', 'local_model');
    return rt.local;
  }
  signals(ctx, binding);
  const result = stage.phase === 'preview'
    ? quota.preview(binding, verified.observations)
    : stage.phase === 'bind'
      ? quota.bind({ spec, intent: stage.intent, billingScope: binding.billingScope }, verified.observations)
      : stage.phase === 'edge'
        ? quota.checkHeld(binding, stage.intent.gateRunId, verified.observations)
        : quota.forLaunch({ spec, intent: stage.intent, billingScope: binding.billingScope }, verified.observations);
  if (result.kind === 'blocked') throw new Held(result.reason, result.retryAt);
  return { kind: 'remote', account: verified.account, identity: verified.identity, profile: verified.profile, ...result.facts };
}

// Always read again *after* a possible writer wait, including forLaunch.
// Return a new object with exactly the authority fields, never a spread of
// arbitrary runtime controls or attributes into trusted project/account facts.
export function compose(ctx: Context, spec: RunSpec, stage: Stage,
  continuation: DispatchFacts['continuation'], state = preparation(ctx, spec)): DispatchFacts {
  const { services, system } = ctx;
  const { verified, binding, rt, repo } = state;
  const { ownerEpoch, workerId, agent, provider, machineId, approvals, capabilities } = rt;
  ensure(services.projects.repositoryIdFor(spec.scope.projectId) === repo.id
    && sameRoute(services.projects.routeFor(spec.scope, spec.stage), spec.route), 'route');
  const reserved = stage.phase === 'edge' ? undefined : resources(ctx, spec, stage, state);
  ensure(equal(runtime(ctx, spec), rt), 'runtime_changed');
  const { projectValidUntil, ...project } = services.projects.launch(structuredClone(spec));
  ensure(equal(account(ctx, spec, rt), verified), 'account_changed');

  // At the process edge all authority callbacks have finished. Check every
  // applicable resource in one WAL snapshot, not a bounded global-revision
  // retry loop that can orphan A under sustained writes to unrelated C.
  let high = 0;
  const backend = reserved ?? transaction(system.db, () => {
    const current = resources(ctx, spec, stage, state);
    const boundary = system.db.prepare(`SELECT high,COALESCE((SELECT high FROM control),0) AS quota_high
      FROM scheduler WHERE id=1`).get();
    ensure(boundary, 'scheduler_missing');
    high = Math.max(Number(boundary.high), binding ? Number(boundary.quota_high) : 0);
    return current;
  }, true);
  // No SQL, commit, callbacks or locks after this clock read on the edge path.
  const now = services.clock.now();
  ensure(isTimestamp(now) && project.now <= now && isTimestamp(projectValidUntil) && now < projectValidUntil
    && isTimestamp(rt.observedAt) && isTimestamp(rt.validUntil) && rt.observedAt <= now && now < rt.validUntil
    && (!verified || verified.observedAt <= now && now < verified.validUntil), 'stale');
  if (stage.phase === 'edge') ensure(high <= now, 'clock');
  else {
    currentControls(system.db, repo.id);
    ensure(system.db.prepare('UPDATE scheduler SET high=? WHERE id=1 AND high<=?').run(now, now).changes === 1, 'clock');
  }
  return { agent, provider, machineId, workerId, ownerEpoch, approvals, capabilities, backend,
    continuation, globallyPaused: false, ...project, now };
}
