import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { reconcileOwnedLaunch, settleOwnedLaunch } from '../src/v2/execution-ownership/coordinator.ts';
import { FakeClock } from '../src/v2/fakes.ts';
import type { AgentError, ExecutionOutcome, QuotaObservation, QuotaPool, RunRoute } from '../src/v2/model.ts';
import { QuotaManager } from '../src/v2/quota-manager/index.ts';
import type { Blocked, QuotaPolicy, QuotaPreparation, QuotaRequest } from '../src/v2/quota-manager/index.ts';
import { clear } from './fixtures/execution-ownership.ts';
import { complete, gateValue, id, ownedFixture, spec } from './fixtures/owned.ts';

const source = new URL('../src/v2/quota-manager/index.ts', import.meta.url).href;
const providerId = spec.route.providerId;
const account = (n: number) => id<'account'>(100 + n);
const pool = (n: number) => id<'quotaPool'>(200 + n);
const generation = 1;
const billingScope = 'shared';
const baseTime = 100;

function topology(cost = 0): QuotaPolicy {
  const shared = [account(1), account(2)];
  const makePool = (n: number, window: string, accountIds = shared): QuotaPool => ({
    id: pool(n), accountIds, window, providerId, owner: 'org', scope: 'all', externalPoolId: n === 3 ? 'other' : 'org-api',
    status: 'verified', revision: 1,
  });
  return {
    pools: [makePool(1, 'hour'), makePool(2, 'week'), makePool(3, 'week', [account(3)])],
    routes: [1, 2, 3].map(n => ({ route: route(n, cost), maxCostMicros: cost })),
    budgets: [
      { providerId, billingScope, accountIds: shared, capMicros: 12, spentMicros: 5, extraSpendAuthorized: true },
      { providerId, billingScope: 'other', accountIds: [account(3)], capMicros: 100, spentMicros: 0, extraSpendAuthorized: true },
    ],
  };
}

function route(n: number, cost = 0) {
  return { ...spec.route, agentId: id<'agent'>(300 + n), backend: {
    kind: 'remote', quotaPoolIds: n === 3 ? [pool(3)] : [pool(1), pool(2)],
    profile: { accountId: account(n), profileId: id<'authProfile'>(400 + n), generation, namespace: 'agent-' + n },
    spend: cost ? 'explicit_budget' : 'included_only',
  } } as const satisfies RunRoute;
}

function proposal(n: number, cost = 0): QuotaPreparation {
  const r = route(n, cost);
  return {
    ownerEpoch: 'epoch', repositoryId: String(n), workerId: id<'worker'>(500 + n), billingScope: n === 3 ? 'other' : billingScope,
    spec: { ...spec, scope: { ...spec.scope, taskId: id<'task'>(600 + n), projectId: id<'project'>(700 + n) },
      worktree: { identity: 'work-' + n, gitCommonDirIdentity: 'repo-' + n },
      route: r, reservationId: id<'reservation'>(800 + n), attemptId: id<'attempt'>(900 + n),
      fence: 'fence-' + n, expiresAt: 500_000_000, sessionNamespace: r.backend.profile.namespace },
  };
}

function bind(pre: QuotaPreparation, gateRunId = 'run-' + pre.repositoryId): QuotaRequest {
  const { repositoryId, workerId, ownerEpoch, spec: s, billingScope } = pre;
  return { spec: s, billingScope, intent: { repositoryId, workerId, ownerEpoch, gateRunId, engine: 'v2',
    taskId: s.scope.taskId, attemptId: s.attemptId, reservationId: s.reservationId, worktree: s.worktree, fence: s.fence } };
}

function storage(t: TestContext, clock = new FakeClock(baseTime)) {
  const dir = mkdtempSync(join(tmpdir(), 'quota-'));
  const path = join(dir, 'quota.db');
  let db = new QuotaManager(path, clock);
  t.after(() => { db.close(); rmSync(dir, { recursive: true }); });
  return { path, clock, get db() { return db; }, reopen() { db.close(); db = new QuotaManager(path, clock); } };
}

function sample(n: number, sequence = 1, observedAt = baseTime, validUntil = 500_000_000): QuotaObservation {
  return { poolId: pool(n), topologyRevision: 1, sequence, observedAt, validUntil, status: 'available' };
}

function observe(db: QuotaManager, observation: QuotaObservation, remaining: number | null = null) {
  return db.observe({ observation, source: 'official', remaining });
}

function setup(t: TestContext, capacity = 1, cost = 0) {
  const s = storage(t);
  s.db.configure(topology(cost));
  for (const n of [1, 2, 3]) observe(s.db, sample(n), capacity);
  return s;
}

function denial(value: { kind: string }, reason: Blocked['reason']) {
  assert.equal(value.kind, 'blocked');
  const result = value as Blocked;
  assert.equal(result.reason, reason);
  return result;
}

test('two simultaneous SQLite writers share one physical slot; unrelated provider contract progresses', async t => {
  const s = setup(t);
  const code = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { QuotaManager } from '${source}';
    const manager = new QuotaManager(workerData.path, { now: () => 100 });
    parentPort.once('message', () => {
      const decision = manager.prepare(workerData.request);
      manager.close();
      parentPort.postMessage(decision);
    });
    parentPort.postMessage('ready');`;
  const workers = [1, 2, 3].map(n => new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)), {
    workerData: { path: s.path, request: proposal(n) },
  }));
  t.after(async () => { await Promise.all(workers.map(w => w.terminate())); });
  await Promise.all(workers.map(w => once(w, 'message')));
  const results = workers.map(w => once(w, 'message'));
  workers.forEach(w => w.postMessage('go'));
  const grants = (await Promise.all(results)).map(([decision]) => decision.kind);
  assert.deepEqual(grants.slice(0, 2).sort(), ['blocked', 'prepared']);
  assert.equal(grants[2], 'prepared');
  s.reopen();
  const winner = grants[0] === 'prepared' ? 1 : 2;
  assert.equal(s.db.pending().length, 2);
  assert.deepEqual(s.db.prepare(proposal(winner)), { kind: 'prepared', replay: true });
  denial(s.db.prepare(proposal(3 - winner)), 'capacity');
  const request = bind(proposal(winner));
  denial(s.db.forLaunch(request), 'binding');
  assert.equal(s.db.bind(request).kind, 'reserved');
  s.reopen();
  assert.equal(s.db.bind(request).kind, 'reserved');
  assert.equal(s.db.forLaunch(request).kind, 'authorized');
  denial(s.db.bind(bind(proposal(winner), 'another')), 'binding');
  assert.equal(s.db.pending().length, 2);
});

test('SIGKILL immediately before/after quota COMMIT rolls back all windows or recovers one exact hold', t => {
  const s = setup(t);
  for (const phase of ['before','after']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      import { readFileSync } from 'node:fs';
      import { QuotaManager } from '${source}';
      const { path, request, phase } = JSON.parse(readFileSync(0,'utf8'));
      const manager = new QuotaManager(path, { now: () => 100 });
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === 'COMMIT' && phase === 'before') process.kill(process.pid, 'SIGKILL');
        exec.call(this, sql);
        if (sql === 'COMMIT' && phase === 'after') process.kill(process.pid, 'SIGKILL');
      };
      manager.prepare(request);`], { input: JSON.stringify({ path: s.path, request: proposal(1), phase }) });
    assert.equal(result.signal, 'SIGKILL', String(result.stderr));
    s.reopen();
    const inspect = new DatabaseSync(s.path, { readOnly: true });
    try {
      assert.equal(inspect.prepare('SELECT COUNT(*) AS n FROM units').get()?.n, phase === 'before' ? 0 : 2);
    } finally { inspect.close(); }
    assert.equal(s.db.pending().length, phase === 'before' ? 0 : 1);
  }
  assert.deepEqual(s.db.prepare(proposal(1)), { kind: 'prepared', replay: true });
  denial(s.db.prepare(proposal(2)), 'capacity');
});

test('full immutable preparation, not just IDs, binds to exactly one Gate run', t => {
  const { db } = setup(t, 3);
  const a = proposal(1);
  const request = bind(a);
  denial(db.bind(request), 'binding');
  assert.equal(db.prepare(a).kind, 'prepared');
  for (const changed of [
    { ...a, workerId: proposal(2).workerId }, { ...a, ownerEpoch: 'other' }, { ...a, repositoryId: '91' },
    { ...a, billingScope: 'other' }, { ...a, spec: { ...a.spec, attemptId: proposal(2).spec.attemptId } },
    { ...a, spec: { ...a.spec, reservationId: proposal(2).spec.reservationId } },
    { ...a, spec: { ...a.spec, fence: 'other' } }, { ...a, spec: { ...a.spec, worktree: spec.worktree } },
    { ...a, spec: { ...a.spec, scope: spec.scope } }, { ...a, spec: { ...a.spec, maxInputBytes: 1 } },
    { ...a, spec: { ...a.spec, diff: { ...a.spec.diff, head: 'other' } } },
  ]) denial(db.bind(bind(changed)), 'binding');
  denial(db.bind({ ...request, intent: { ...request.intent, taskId: spec.scope.taskId } }), 'binding');
  assert.equal(db.pending()[0]?.gateRunId, null);
  assert.equal(db.bind(request).kind, 'reserved');
  denial(db.prepare(a), 'binding');
  denial(db.forLaunch({ ...request, intent: { ...request.intent, ownerEpoch: 'changed' } }), 'binding');
  const other = proposal(2);
  denial(db.reserve(bind({ ...other, repositoryId: a.repositoryId }, request.intent.gateRunId)), 'binding');
  denial(db.prepare({ ...other, spec: { ...other.spec, scope: a.spec.scope } }), 'pending');
  assert.deepEqual(db.pending(), [{ preparation: a, gateRunId: request.intent.gateRunId }]);
});

test('canonical tuple, billing and topology cannot be split, omitted or changed by a second connection', t => {
  const s = storage(t);
  const policy = topology();
  const [first] = policy.pools;
  assert.ok(first);
  assert.throws(() => s.db.configure({ ...policy, pools: [...policy.pools,
    { ...first, id: pool(9), owner: 'ORG' }] }), /pool_alias/);
  assert.throws(() => s.db.configure({ ...policy, budgets: [...policy.budgets,
    { providerId, billingScope: 'alias', accountIds: [account(1)], spentMicros: 0, capMicros: 20 }] }), /billing_alias/);
  const one = route(1);
  const omit = { ...one, backend: { ...one.backend, quotaPoolIds: [pool(1)] } };
  assert.throws(() => s.db.configure({ ...policy, routes: [{ route: omit, maxCostMicros: 0 }] }), /incomplete_topology/);
  s.db.configure(policy);
  s.reopen();
  s.db.configure(policy);
  assert.throws(() => s.db.configure({ ...policy, pools: policy.pools.map(p => ({ ...p, revision: 2 })) }), /policy_changed/);
  const a = proposal(1);
  denial(s.db.prepare({ ...a, spec: { ...a.spec, route: omit } }), 'topology');
  denial(s.db.prepare({ ...a, billingScope: 'other' }), 'spend');
  denial(s.db.prepare({ ...a, spec: { ...a.spec, route: { ...one, model: 'other' } } }), 'topology');
  denial(s.db.prepare({ ...a, spec: { ...a.spec, route: {
    ...one, backend: { ...one.backend, profile: { ...one.backend.profile, generation: 2 } },
  } } }), 'topology');
  assert.deepEqual(s.db.pending(), []);
});

test('missing, unknown, expired, conflicting and reordered observations do not grant capacity', t => {
  const s = storage(t);
  const { db, clock } = s;
  db.configure(topology());
  const a = proposal(1);
  denial(db.prepare(a), 'unmeasured');
  observe(db, sample(1), 10);
  observe(db, sample(2), null);
  denial(db.prepare(a), 'capacity_unknown');
  assert.equal(observe(db, { ...sample(2, 2), topologyRevision: 0 }, 10), false);
  assert.throws(() => observe(db, sample(2, 2), -1), /quota_sample/);
  assert.throws(() => observe(db, sample(2, 2), 0.3), /quota_sample/);
  assert.equal(observe(db, { ...sample(2, 2), status: 'unknown' }), true);
  denial(db.prepare(a), 'unavailable');
  assert.equal(observe(db, sample(2, 1), 10), false);
  assert.equal(observe(db, sample(2, 2), 10), false);
  denial(db.prepare(a), 'conflict');
  assert.equal(observe(db, sample(2, 3, 101), 10), false);
  denial(db.prepare(a), 'conflict');
  assert.equal(observe(db, sample(2, 4, 100, 101), 1), true);
  clock.advance(1);
  denial(db.prepare(a), 'stale');
  assert.equal(observe(db, sample(2, 5, 101), 1), true);
  assert.equal(db.prepare(a).kind, 'prepared');
  assert.equal(observe(db, sample(2, 6, 100), 100), false);
  denial(db.bind(bind(a)), 'conflict');
  assert.equal(db.pending()[0]?.gateRunId, bind(a).intent.gateRunId);
  assert.equal(observe(db, sample(2, 7, 101), 0), true);
  denial(db.forLaunch(bind(a)), 'capacity');
});

test('short and weekly limits use the latest time and require fresh post-reset measurements of both', t => {
  const s = setup(t);
  observe(s.db, { ...sample(1, 2), status: 'limited', resetsAt: 120 });
  observe(s.db, { ...sample(2, 2), status: 'limited', resetsAt: 140 });
  assert.equal(denial(s.db.prepare(proposal(1)), 'quota_limited').retryAt, 140);
  assert.equal(s.db.prepare(proposal(3)).kind, 'prepared');
  s.clock.advance(40);
  s.reopen();
  observe(s.db, sample(1, 3, 120), 5);
  observe(s.db, sample(2, 3, 139), 5);
  denial(s.db.prepare(proposal(2)), 'quota_limited');
  observe(s.db, sample(2, 4, 140), 1);
  assert.equal(s.db.prepare(proposal(1)).kind, 'prepared');
  denial(s.db.prepare(proposal(2)), 'capacity');
});

test('unknown reset uses durable bounded backoff and jitter; six limits or 24 hours require review', t => {
  for (const mode of ['six', 'day']) {
    const s = setup(t);
    const a = proposal(1);
    for (let count = 1; count <= (mode === 'six' ? 6 : 1); count++) {
      const now = s.clock.now();
      const limit = { ...sample(1, count + 1, now), status: 'limited', resetsAt: count % 2 ? null : now - 1 } as const;
      assert.equal(observe(s.db, limit), true);
      s.reopen();
      assert.equal(observe(s.db, limit), false);
      if (count === 6) break;
      const retry = denial(s.db.prepare(a), 'quota_limited').retryAt;
      assert.ok(retry && retry >= now + 60_000 * 2 ** (count - 1) && retry <= now + 3_600_000);
      s.clock.advance(mode === 'day' ? 86_400_000 : retry - now);
      if (mode === 'six') denial(s.db.prepare(a), 'quota_limited');
    }
    denial(s.db.prepare(a), 'circuit_open');
    observe(s.db, sample(1, 10, s.clock.now()), 5);
    denial(s.db.prepare(a), 'circuit_open');
    assert.equal(s.db.prepare(proposal(3)).kind, 'prepared');
  }
});

test('expired or ambiguous holds do not free capacity, even after fresh observation and clock rollback', t => {
  const s = setup(t);
  const a = proposal(1);
  assert.equal(s.db.reserve(bind({ ...a, spec: { ...a.spec, expiresAt: 101 } })).kind, 'reserved');
  s.clock.advance(1);
  observe(s.db, sample(1, 2, 101), 1);
  s.reopen();
  denial(s.db.prepare(proposal(2)), 'capacity');
  const stale = new QuotaManager(s.path, new FakeClock(100));
  try { denial(stale.prepare(proposal(3)), 'clock'); } finally { stale.close(); }
  assert.equal(s.db.pending().length, 1);
});

test('budget charges aggregate across agents independent of fresh quota; paid spend requires explicit opt-in', t => {
  const s = setup(t, 10, 4);
  const saved = s.db.reserve(bind(proposal(1, 4)));
  assert.equal(saved.kind, 'reserved');
  assert.equal(saved.facts.extraSpendAuthorized, true);
  s.reopen();
  observe(s.db, sample(1, 2), 50);
  denial(s.db.prepare(proposal(2, 4)), 'spend');
  assert.equal(s.db.prepare(proposal(3, 4)).kind, 'prepared');
  const blocked = storage(t);
  const policy = topology(4);
  blocked.db.configure({ ...policy, budgets: policy.budgets.map(b => ({ ...b, extraSpendAuthorized: false })) });
  denial(blocked.db.prepare(proposal(1, 4)), 'spend');
  assert.throws(() => storage(t).db.configure({ ...policy, routes: [{ route: route(1), maxCostMicros: 1 }] }), /budget_binding/);
});

test('trusted Account drift is applied to the shared window atomically, even when no new hold is created', t => {
  for (const changed of [
    { ...sample(2, 2), status: 'limited', resetsAt: 800 } as const,
    { ...sample(2, 2), status: 'unknown' } as const,
    { ...sample(2, 1), status: 'unavailable' } as const,
  ]) {
    const s = setup(t, 5);
    const current = [sample(1), sample(2)];
    denial(s.db.prepare(proposal(1), [sample(1)]), 'observation_mismatch');
    denial(s.db.prepare(proposal(1), [sample(1), sample(1)]), 'observation_mismatch');
    assert.equal(s.db.prepare(proposal(1), [sample(1), changed]).kind, 'blocked');
    assert.deepEqual(s.db.pending(), []);
    s.reopen();
    assert.equal(s.db.prepare(proposal(2), current).kind, 'blocked');
    assert.equal(s.db.prepare(proposal(2)).kind, 'blocked');
    assert.equal(s.db.prepare(proposal(3), [sample(3)]).kind, 'prepared');
  }
});

test('launch checks Account observations again; positive status alone never replenishes capacity', t => {
  const s = setup(t, 5);
  const request = bind(proposal(1));
  assert.equal(s.db.reserve(request, [sample(2), sample(1)]).kind, 'reserved');
  assert.equal(s.db.forLaunch(request, [sample(1), sample(2)]).kind, 'authorized');
  const newer = sample(1, 2);
  denial(s.db.forLaunch(request, [newer, sample(2)]), 'capacity_unknown');
  s.reopen();
  denial(s.db.prepare(proposal(2)), 'capacity_unknown');
  assert.equal(observe(s.db, newer, 3), true);
  denial(s.db.forLaunch(request, [sample(1), sample(2)]), 'observation_mismatch');
  assert.equal(s.db.forLaunch(request, [newer, sample(2)]).kind, 'authorized');
  const limit = { ...sample(1, 3), status: 'limited', resetsAt: 120 } as const;
  denial(s.db.forLaunch(request, [limit, sample(2)]), 'quota_limited');
  denial(s.db.prepare(proposal(2)), 'quota_limited');
  s.clock.advance(20);
  const after = sample(1, 4, 120);
  s.db.report(after);
  denial(s.db.forLaunch(request), 'quota_limited');
  observe(s.db, after, 1);
  assert.equal(s.db.forLaunch(request).kind, 'authorized');
  denial(s.db.prepare(proposal(2)), 'capacity');
});

async function discharge(t: TestContext, result: ExecutionOutcome | null, signal?: 'limited' | 'unknown' | 'available') {
  const s = storage(t);
  const f = ownedFixture(t);
  const { intent, goodFacts, deps, audit } = f;
  const request = { intent, spec, billingScope: 'plan' };
  const shared = goodFacts.backend.pools[0];
  const otherProfile = route(2).backend.profile;
  const peer = proposal(2);
  const other = { ...peer, billingScope: 'plan', spec: { ...peer.spec, route: { ...route(2),
    backend: { ...route(2).backend, quotaPoolIds: [shared.id] } } } };
  s.db.configure({
    pools: [{ ...shared, accountIds: [shared.accountIds[0], otherProfile.accountId] }],
    routes: [request, other].map(x => ({ route: x.spec.route, maxCostMicros: 0 })),
    budgets: [{ providerId, billingScope: 'plan', accountIds: [shared.accountIds[0], otherProfile.accountId],
      capMicros: 0, spentMicros: 0 }],
  });
  const first = goodFacts.backend.observations[0];
  observe(s.db, first, signal ? 8 : 1);
  const receipt = s.db.reserve(request);
  assert.equal(receipt.kind, 'reserved');
  f.updateFacts({ ...goodFacts, backend: { ...goodFacts.backend, ...receipt.facts } });
  if (result) await f.start();
  else {
    await f.store.registerLaunchIntent(intent, 1, audit);
    f.checks.observe({ ...clear, settledRunId: intent.gateRunId });
  }
  const observation = { ...first, sequence: 2, observedAt: 101, status: signal,
    ...(signal === 'limited' && { resetsAt: 500 }) } as QuotaObservation;
  await reconcileOwnedLaunch(deps, intent, {
    launch: result ? f.started : null, exit: result ? f.exited : f.canceled,
    events: signal ? [{ kind: 'quota', version: 1, sequence: 1, attemptId: intent.attemptId,
      occurredAt: 101, observation }] : [],
    completion: result ? { ...complete(result, signal ? 2 : 1), occurredAt: 102 } : null, observedAt: 103,
  }, audit);
  const pending = await f.store.readAttempt(intent);
  assert.ok(pending);
  s.clock.advance(5);
  assert.throws(() => s.db.settle(request, pending), /quota_release/);
  assert.equal(s.db.pending().length, 1);
  f.checks.observe({ ...clear, settledRunId: intent.gateRunId });
  gateValue(await settleOwnedLaunch(deps, intent));
  const release = await f.store.readAttempt(intent);
  assert.ok(release);
  assert.throws(() => s.db.settle(request, { ...release, execution: { ...release.execution, exitEvidence: f.canceled,
    evidenceConflict: true } }), /quota_release/);
  assert.equal(s.db.settle(request, release), true);
  s.reopen();
  assert.equal(s.db.settle(request, release), false);
  assert.deepEqual(s.db.pending(), []);
  denial(s.db.forLaunch(request), 'settled');
  return { s, request, first, other };
}

test('confirmed Gate cancellation refunds once; an actual start stays charged until a newer measurement', async t => {
  const canceled = await discharge(t, null);
  assert.equal(canceled.s.db.prepare(canceled.other).kind, 'prepared');
  const { s, first, other } = await discharge(t, { kind: 'interrupted' });
  denial(s.db.prepare(other), 'capacity');
  observe(s.db, { ...first, sequence: 2, observedAt: s.clock.now() }, 1);
  denial(s.db.prepare(other), 'capacity');
  s.clock.advance(1);
  observe(s.db, { ...first, sequence: 3, observedAt: s.clock.now() }, 1);
  assert.equal(s.db.prepare(other).kind, 'prepared');
});

test('settlement imports Domain stream restrictions even if terminal outcome is not related to quota', async t => {
  for (const status of ['limited', 'unknown', 'available'] as const) {
    const { s, other } = await discharge(t, { kind: 'interrupted' }, status);
    denial(s.db.prepare(other), status === 'limited' ? 'quota_limited' : status === 'unknown' ? 'unavailable' : 'capacity_unknown');
  }
});

test('a structured quota error closes the physical window and never rotates the Task to a different account', async t => {
  const backend = spec.route.backend;
  assert.equal(backend.kind, 'remote');
  const { s, other } = await discharge(t, { kind: 'failed', error: {
    kind: 'quota_limited', poolId: backend.quotaPoolIds[0]!, evidence: 'structured', resetsAt: 120, diagnosticRef: 'redacted',
  } });
  assert.equal(denial(s.db.prepare(other), 'quota_limited').retryAt, 120);
  denial(s.db.prepare({ ...other, spec: { ...other.spec, scope: spec.scope } }), 'route_change');
});

test('Safety, copyright, unknown and authentication failures never become quota waits or automatic reroutes', async t => {
  for (const kind of ['content_safety', 'copyright_filter', 'unknown_agent_error', 'auth_error', 'permission_denied'] as const) {
    const error: AgentError = { kind, evidence: 'structured', diagnosticRef: 'redacted' };
    const { s, other, first } = await discharge(t, { kind: 'failed', error });
    s.clock.advance(1);
    observe(s.db, { ...first, sequence: 2, observedAt: s.clock.now() }, 1);
    denial(s.db.prepare({ ...other, spec: { ...other.spec, scope: spec.scope } }), kind);
    assert.equal(s.db.prepare(other).kind, 'prepared');
  }
});

test('unknown schema is neither reused nor repaired, even after opening a client', t => {
  const s = setup(t);
  const outside = new DatabaseSync(s.path);
  try {
    outside.exec('CREATE TABLE future_migration(id INTEGER PRIMARY KEY)');
    assert.throws(() => s.db.prepare(proposal(1)), /unsupported_quota_database/);
    assert.throws(() => new QuotaManager(s.path, s.clock), /unsupported_quota_database/);
    assert.equal(outside.prepare('SELECT COUNT(*) AS n FROM holds').get()?.n, 0);
  } finally { outside.close(); }
});

test('a newer topology quarantines the affected physical window across reopen and both feed paths', t => {
  for (const viaAccount of [true, false]) {
    const s = setup(t, 10);
    const request = bind(proposal(1));
    assert.equal(s.db.reserve(request).kind, 'reserved');
    const changed = { ...sample(2, 2), status: 'limited', topologyRevision: 2, resetsAt: 9000 } as const;
    if (viaAccount) denial(s.db.forLaunch(request, [sample(1), changed]), 'observation_mismatch');
    else assert.equal(observe(s.db, changed), false);
    s.reopen();
    assert.equal(observe(s.db, sample(2, 3), 10), false);
    denial(s.db.forLaunch(request), 'conflict');
    denial(s.db.prepare(proposal(2)), 'conflict');
    assert.equal(s.db.prepare(proposal(3)).kind, 'prepared');
  }
});

test('standalone clock rollback cannot discard a reduced balance or restriction on a shared pool', t => {
  for (const kind of ['balance', 'restriction', 'admission'] as const) {
    const s = setup(t);
    s.clock.advance(2);
    observe(s.db, sample(3, 2, 102), 2);
    const slow = new QuotaManager(s.path, new FakeClock(101));
    try {
      const next = sample(1, 2, 101);
      const limit = { ...next, status: 'limited', resetsAt: 130 } as const;
      if (kind === 'admission') denial(slow.prepare(proposal(1), [limit, sample(2)]), 'clock');
      else assert.throws(() => kind === 'balance' ? observe(slow, next, 0) : slow.report(limit), /quota_clock/);
    } finally { slow.close(); }
    s.reopen();
    denial(s.db.prepare(proposal(2)), kind === 'balance' ? 'capacity_unknown' : 'quota_limited');
    assert.equal(s.db.prepare(proposal(3)).kind, 'prepared');
    observe(s.db, sample(1, 3, 102), 1);
    if (kind !== 'balance') {
      denial(s.db.prepare(proposal(2)), 'quota_limited');
      s.clock.advance(28);
      observe(s.db, sample(1, 4, 130), 1);
    }
    assert.equal(s.db.prepare(proposal(2)).kind, 'prepared');
  }
});

test('a later sequence with a regressed provider timestamp still fences the known reset', t => {
  const s = setup(t);
  s.clock.advance(2);
  observe(s.db, sample(1, 2, 102), 1);
  assert.equal(s.db.report({ ...sample(1, 3, 101), status: 'limited', resetsAt: 150 }), false);
  s.reopen();
  observe(s.db, sample(1, 4, 102), 1);
  assert.equal(denial(s.db.prepare(proposal(2)), 'quota_limited').retryAt, 150);
  s.clock.advance(48);
  observe(s.db, sample(1, 5, 150), 1);
  assert.equal(s.db.prepare(proposal(2)).kind, 'prepared');
});

test('two versions of a single unknown reset do not count as two independent limits', t => {
  const s = setup(t);
  for (const sequence of [2, 3, 4]) {
    const limit = { ...sample(1, sequence), status: 'limited', resetsAt: null } as const;
    assert.equal(s.db.report(limit), true);
    assert.equal(s.db.report({ ...limit, validUntil: 499_999_999 }), false);
  }
  s.reopen();
  s.clock.advance(600_000);
  observe(s.db, sample(1, 5, s.clock.now()), 1);
  assert.equal(s.db.prepare(proposal(2)).kind, 'prepared');
});

test('invalid topology revision cannot permanently quarantine an unchanged pool', t => {
  const s = setup(t);
  assert.throws(() => s.db.report({ ...sample(1, 2), topologyRevision: 1.5 }), /quota_sample/);
  s.reopen();
  observe(s.db, sample(1, 3), 1);
  assert.equal(s.db.prepare(proposal(2)).kind, 'prepared');
});
