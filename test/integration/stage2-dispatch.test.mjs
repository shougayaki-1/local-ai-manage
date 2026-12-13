// #26 + #27 + #34, disposable stores only; no provider or product Scheduler.
// Run from the exact temporary integration tree: node --test test/integration/stage2-dispatch.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { QuotaManager } from '../../src/v2/quota-manager/index.ts';
import { launchBlock } from '../../src/v2/authority.ts';
import { OwnershipGate } from '../../src/v2/execution-ownership/gate.ts';
import { settleOwnedLaunch } from '../../src/v2/execution-ownership/coordinator.ts';
import { reserveTask } from '../../src/v2/lifecycle.ts';
import { admissionFor } from '../../src/v2/sqlite/database.ts';
import { SQLiteExecutionStore } from '../../src/v2/sqlite/store.ts';
import { supervisorChecks } from '../../src/v2/supervisor/delivery.ts';
import { SQLiteSupervisorJournal } from '../../src/v2/supervisor/sqlite-journal.ts';
import { nonReentrant, WorkerSupervisor } from '../../src/v2/supervisor/supervisor.ts';
import { fakeRun } from '../../src/v2/fakes.ts';
import { fixtureChecks } from '../fixtures/execution-ownership.ts';
import { gateValue, id, ownedFixture, queued, attempt, reservation, spec } from '../fixtures/owned.ts';
import { projectFixture } from '../fixtures/project-registry.ts';
import { fakeAccounts } from '../fixtures/account-manager.ts';

const clock = { now: () => 100 };

function executionBinding(seed, index, poolIds, scope) {
  const attemptId = id(2000 + index);
  const reservationId = id(2100 + index);
  const accountId = id(2200 + index);
  const profileId = id(2300 + index);
  const agentId = id(2400 + index);
  const repositoryId = String(100 + index);
  const agent = { ...seed.agent, id: agentId };
  const account = { ...seed.backend.account, id: accountId, subject: 'synthetic-subject-' + index, billingScope: scope };
  const namespace = 'integration-' + index;
  const route = { ...spec.route, agentId, backend: { ...spec.route.backend, quotaPoolIds: poolIds,
    profile: { accountId, profileId, generation: 1, namespace } } };
  const task = { ...queued, id: id(2500 + index), projectId: id(2600 + index), issueId: id(2700 + index) };
  const binding = { ...spec, attemptId, reservationId, fence: 'dispatch-fence-' + index, route,
    scope: { projectId: task.projectId, issueId: task.issueId, taskId: task.id, policyRevision: task.policyRevision },
    worktree: { identity: 'synthetic-worktree-' + index, gitCommonDirIdentity: 'synthetic-common-' + index },
    sessionNamespace: namespace };
  return { task, agent, account, binding, repositoryId,
    project: projectFixture(binding, repositoryId),
    capability: { ...seed.capabilities[0], route },
    auditTask: index };
}

function startDecisionLabel(decision) {
  assert.equal(typeof decision.kind, 'string');
  return decision.kind;
}

async function setup(t, shortRemaining = 1) {
  const { currentOwner, audit, goodFacts } = ownedFixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'lam-stage2-'));
  const paths = { domain: join(dir, 'domain.db'), quota: join(dir, 'quota.db'), journal: join(dir, 'supervisor.db') };
  let store = new SQLiteExecutionStore(paths.domain);
  let journal = new SQLiteSupervisorJournal(paths.journal, 'create');
  let manager = new QuotaManager(paths.quota, clock);
  let otherClient = new QuotaManager(paths.quota, clock);
  function gateFor() {
    return new OwnershipGate(store.ledger, supervisorChecks(fixtureChecks().checks, journal));
  }
  let gate = gateFor();
  const short = id(2801), week = id(2802), independent = id(2803);
  const a = executionBinding(goodFacts, 1, [short, week], 'shared-billing');
  const b = executionBinding(goodFacts, 2, [short, week], 'shared-billing');
  const c = executionBinding(goodFacts, 3, [independent], 'independent-billing');
  const members = [a, b, c];
  const providers = goodFacts.provider;
  const base = goodFacts.backend.pools[0];
  function pool(poolId, window, externalPoolId, accounts, owner) {
    return { ...base, id: poolId, owner, externalPoolId, accountIds: accounts, window };
  }
  const pools = [
    pool(short, 'short', 'short', [a.account.id, b.account.id], 'shared'),
    pool(week, 'week', 'week', [a.account.id, b.account.id], 'shared'),
    pool(independent, 'week', 'isolated', [c.account.id], 'independent'),
  ];
  const observation = pool => ({ poolId: pool.id, topologyRevision: pool.revision, sequence: 1,
    observedAt: 90, validUntil: 150, status: 'available' });
  manager.configure({ pools, routes: members.map(v => ({ route: v.binding.route, maxCostMicros: 0 })),
    budgets: [
      { providerId: providers.id, billingScope: 'shared-billing', accountIds: [a.account.id, b.account.id], capMicros: 0, spentMicros: 0 },
      { providerId: providers.id, billingScope: 'independent-billing', accountIds: [c.account.id], capMicros: 0, spentMicros: 0 },
    ] });
  for (const v of pools) manager.observe({ observation: observation(v), remaining: v.id === short ? shortRemaining : 5, source: 'official' });
  for (const v of members) {
    store.ledger.initialize(v.repositoryId, currentOwner);
    gateValue(gate.resume(v.repositoryId, currentOwner));
    const vPools = pools.filter(pool => pool.accountIds.includes(v.account.id));
    const { manager: accountManager, backend } = fakeAccounts({
      ...goodFacts, agent: v.agent, approvedRoute: v.binding.route,
      backend: { ...goodFacts.backend, account: v.account, profile: { ...goodFacts.backend.profile,
        id: v.binding.route.backend.profile.profileId, accountId: v.account.id, agentId: v.agent.id,
        namespace: v.binding.route.backend.profile.namespace },
      identity: { status: 'verified', providerId: v.account.providerId, subject: v.account.subject, billingScope: v.account.billingScope },
      pools: vPools, observations: vPools.map(observation) }
    }, clock);
    await accountManager.connect(v.binding.route, v.agent);
    await accountManager.refresh(v.binding.route, v.agent);
    Object.assign(v, { accountManager, credentials: backend });
  }
  const withAdmission = nonReentrant(admissionFor(paths.domain));
  const spawned = new Map();
  const current = new Map();
  const terminal = new Set();
  const host = {
    boot: 'synthetic-boot',
    spawn(key, spec, intent) {
      assert.equal(spec.attemptId, intent.attemptId);
      assert.ok(!spawned.has(intent.attemptId), 'permit spent more than once');
      const pid = 905 + spawned.size;
      const { run, complete } = fakeRun();
      const exit = Promise.withResolvers();
      const identity = { ...key, pid, group: pid };
      spawned.set(intent.attemptId, { resolve: () => { complete({ version: 1, attemptId: intent.attemptId, sequence: 1,
        occurredAt: clock.now(), kind: 'complete', outcome: { kind: 'interrupted' } }); exit.resolve({ code: 0, signal: null }); }, identity });
      return { identity, acknowledged: Promise.resolve({ effectiveRoute: spec.route, run }),
        exited: exit.promise, activate() {}, abandon() { assert.fail('unexpected abandon'); } };
    },
    async inspect(_key, process) {
      const match = [...spawned].find(([, value]) => value.identity.pid === process.pid);
      assert.ok(match);
      return terminal.has(match[0]) ? { status: 'empty', members: [] } : { status: 'live', members: [process.pid] };
    },
    requestStop() { assert.fail('fixture must not signal a real or synthetic process'); },
  };
  function factsFor(v, quotaFacts, account) {
    const project = v.project.registry.launch(v.binding);
    const order = xs => xs.slice().sort((a, b) => a.poolId.localeCompare(b.poolId));
    assert.deepEqual(order(account.observations), order(quotaFacts.observations), 'quota observations must share one canonical feed');
    assert.ok(account.observedAt <= project.now && project.now < account.validUntil, 'account sample expired during preparation');
    return { ...goodFacts, ...project, ownerEpoch: currentOwner.epoch, agent: v.agent,
      capabilities: [v.capability], backend: { kind: 'remote', account: account.account, profile: account.profile,
        identity: account.identity, ...quotaFacts } };
  }
  function dependencies() {
    return { gate, store, inbox: store, withAdmission,
      repositoryIdFor: projectId => members.find(v => v.task.projectId === projectId)?.project.registry.repositoryIdFor(projectId) ?? null,
      dispatchFacts: intent => {
        const { v, request } = current.get(intent.attemptId);
        const account = v.accountManager.forDispatch(v.binding.route, v.agent);
        const decision = manager.forLaunch(request, account.observations);
        if (decision.kind !== 'authorized') throw new Error('quota not authorized: ' + decision.reason);
        const currentAccount = v.accountManager.forDispatch(v.binding.route, v.agent);
        assert.deepEqual(currentAccount, account, 'account changed while checking the shared pool');
        return factsFor(v, decision.facts, currentAccount);
      } };
  }
  function supervisor(deps = dependencies()) {
    return new WorkerSupervisor({ deps, journal, host, clock,
      external: { async verify(record) { return terminal.has(record.intent.attemptId) ? 'terminated_and_reconciled' : 'unknown'; } } });
  }
  function reopen() {
    manager.close();
    otherClient.close();
    journal.close();
    store.close();
    manager = new QuotaManager(paths.quota, clock);
    otherClient = new QuotaManager(paths.quota, clock);
    store = new SQLiteExecutionStore(paths.domain);
    journal = new SQLiteSupervisorJournal(paths.journal);
    gate = gateFor();
  }
  t.after(() => { manager.close(); otherClient.close(); journal.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  function proposal(v) {
    return { repositoryId: v.repositoryId, workerId: reservation.workerId, ownerEpoch: currentOwner.epoch,
      spec: v.binding, billingScope: v.account.billingScope };
  }
  async function save(v, quotaClient = manager, saveCommit = store.commit.bind(store)) {
    const pending = proposal(v);
    v.project.registry.launch(v.binding);
    const account = v.accountManager.forDispatch(v.binding.route, v.agent);
    const prepared = quotaClient.prepare(pending, account.observations);
    if (prepared.kind !== 'prepared') return { decision: prepared };
    assert.deepEqual(v.accountManager.forDispatch(v.binding.route, v.agent), account);
    v.project.registry.launch(v.binding);
    // This fixture deliberately does not implement Scheduler. Prepare is durable
    // BEFORE allocating the existing Gate slot; only winners get Domain reservations.
    const gateRunId = gateValue(gate.reserve(v.repositoryId, currentOwner));
    const intent = { engine: 'v2', repositoryId: v.repositoryId, gateRunId, taskId: v.task.id, worktree: v.binding.worktree,
      ownerEpoch: pending.ownerEpoch, workerId: pending.workerId, attemptId: v.binding.attemptId,
      reservationId: v.binding.reservationId, fence: v.binding.fence };
    const request = { intent, spec: v.binding, billingScope: v.account.billingScope };
    const decision = quotaClient.bind(request, account.observations);
    assert.equal(decision.kind, 'reserved');
    const execution = reserveTask(v.task, { ...attempt, id: v.binding.attemptId, spec: v.binding },
      { ...reservation, id: v.binding.reservationId, attemptId: v.binding.attemptId, taskId: v.task.id,
        route: v.binding.route, worktree: v.binding.worktree, ownerEpoch: intent.ownerEpoch, fence: intent.fence },
      { ...goodFacts, ...v.project.registry.launch(v.binding) });
    current.set(intent.attemptId, { v, request });
    await saveCommit(0, { revision: 1, execution }, audit);
    return { decision, intent, request };
  }
  async function launch(saved, f = supervisor()) {
    const facts = dependencies().dispatchFacts(saved.intent);
    const { execution } = await store.read(saved.intent.taskId);
    assert.equal(launchBlock(execution.task, execution.attempt, execution.reservation, facts), null);
    const run = await f.start(saved.intent, { kind: 'fresh', prompt: 'synthetic fixture only' }, audit);
    assert.ok(spawned.has(saved.intent.attemptId));
    return run;
  }
  return { a, b, c, get manager() { return manager; }, get otherClient() { return otherClient; },
    get store() { return store; }, get gate() { return gate; }, get journal() { return journal; }, proposal, save, launch, spawned, reopen, audit, dependencies, supervisor, terminal };
}

test('different repos, agents and accounts share remaining one; independent pool advances through real Gate', async t => {
  const f = await setup(t);
  const [a, b, c] = await Promise.all([f.save(f.a), f.save(f.b, f.otherClient), f.save(f.c)]);
  assert.equal([a, b].filter(x => startDecisionLabel(x.decision) === 'reserved').length, 1);
  assert.equal(c.decision.kind, 'reserved');
  const [winner, loser, notAdmitted] = a.intent ? [a, b, f.b] : [b, a, f.a];
  assert.equal(loser.decision.kind, 'blocked');
  assert.equal(loser.intent, undefined);
  assert.equal(await f.store.read(notAdmitted.task.id), null);
  assert.equal(f.store.ledger.read(notAdmitted.repositoryId).run, null);
  const supervisor = f.supervisor();
  await Promise.all([f.launch(winner, supervisor), f.launch(c, supervisor)]);
  assert.equal(f.spawned.size, 2);
  const record = await f.store.readAttempt(winner.intent);
  assert.equal(record.execution.reservation.status, 'active');
  assert.equal(f.journal.read(winner.intent).decision.kind, 'spent');
  await assert.rejects(supervisor.start(winner.intent, { kind: 'fresh', prompt: 'not sent twice' }, f.audit));
  assert.equal(f.spawned.size, 2);
});

test('lost Domain commit response keeps the exact quota hold; reopen cannot create a second start', async t => {
  const f = await setup(t);
  let durable;
  await assert.rejects(f.save(f.a, f.manager, async (...args) => {
    await f.store.commit(...args);
    durable = args[1].execution;
    throw new Error('simulated post-commit response loss');
  }), /post-commit response loss/);
  const gateRunId = f.store.ledger.read(f.a.repositoryId).run.id;
  const authoritative = { repositoryId: f.a.repositoryId, gateRunId, taskId: f.a.task.id, engine: 'v2',
    worktree: f.a.binding.worktree, workerId: durable.reservation.workerId, ownerEpoch: durable.reservation.ownerEpoch,
    fence: durable.reservation.fence, attemptId: durable.attempt.id, reservationId: durable.reservation.id };
  const request = { intent: authoritative, spec: f.a.binding, billingScope: f.a.account.billingScope };
  f.reopen();
  assert.deepEqual(f.manager.pending().map(({ gateRunId }) => gateRunId), [gateRunId]);
  assert.equal(f.manager.prepare(f.proposal(f.b)).kind, 'blocked');
  assert.equal(f.manager.forLaunch(request).kind, 'authorized');
  assert.equal((await f.store.read(f.a.task.id)).execution.reservation.status, 'reserved');
  await f.launch({ intent: authoritative });
  f.reopen();
  await assert.rejects(f.supervisor().start(authoritative, { kind: 'fresh', prompt: 'not sent twice' }, f.audit));
  assert.equal(f.spawned.size, 1);
});

test('failed Domain save before commit is neither launch authority nor shared quota refund', async t => {
  const f = await setup(t);
  await assert.rejects(f.save(f.a, f.manager, async () => { throw new Error('simulated disk write failure'); }), /disk write failure/);
  const staged = f.store.ledger.read(f.a.repositoryId).run;
  f.reopen();
  assert.equal(await f.store.read(f.a.task.id), null);
  assert.equal(f.manager.prepare(f.proposal(f.b)).kind, 'blocked');
  await assert.rejects(f.supervisor().start({ engine: 'v2', repositoryId: f.a.repositoryId,
    gateRunId: staged.id, worktree: f.a.binding.worktree, taskId: f.a.task.id,
    workerId: f.proposal(f.a).workerId, ownerEpoch: f.proposal(f.a).ownerEpoch,
    attemptId: f.a.binding.attemptId, reservationId: f.a.binding.reservationId, fence: f.a.binding.fence },
  { kind: 'fresh', prompt: 'not sent' }, f.audit));
  assert.equal(f.spawned.size, 0);
  await f.launch(await f.save(f.c));
  assert.equal(f.spawned.size, 1);
});

test('authority is recollected; changed Project diff after reserve refuses the actual launch', async t => {
  const f = await setup(t);
  const saved = await f.save(f.a);
  f.a.project.update({ diff: { ...f.a.binding.diff, digest: 'sha256:changed' } });
  await assert.rejects(f.supervisor().start(saved.intent, { kind: 'fresh', prompt: 'not sent' }, f.audit));
  assert.equal(f.spawned.size, 0);
});

test('credential revocation after reserve refuses the actual launch without account fallback', async t => {
  const f = await setup(t);
  const saved = await f.save(f.a);
  f.a.credentials.invalidate(f.a.binding.route.backend.profile.profileId);
  await assert.rejects(f.supervisor().start(saved.intent, { kind: 'fresh', prompt: 'not sent' }, f.audit));
  assert.equal(f.spawned.size, 0);
});

test('spent permit is settled only after independent exit, Domain release, Gate and journal completion', async t => {
  const f = await setup(t);
  const saved = await f.save(f.a);
  const s = f.supervisor();
  const run = await f.launch(saved, s);
  const consumed = s.consume(saved.intent, run, f.audit);
  assert.equal((await s.recover(saved.intent, f.audit)).terminal, undefined);
  assert.equal((await settleOwnedLaunch(f.dependencies(), saved.intent, f.audit)).ok, false);
  f.terminal.add(saved.intent.attemptId);
  f.spawned.get(saved.intent.attemptId).resolve();
  await consumed;
  assert.ok(f.journal.read(saved.intent).decision.death);
  assert.equal((await s.recover(saved.intent, f.audit)).terminal.kind, 'exit_confirmed');
  gateValue(await settleOwnedLaunch(f.dependencies(), saved.intent, f.audit));
  await s.replay(saved.intent, f.audit);
  const record = await f.store.readAttempt(saved.intent);
  assert.equal(record.gateRelease, 'confirmed');
  assert.equal(record.execution.reservation.status, 'released');
  assert.deepEqual(f.store.pending(), []);
  assert.deepEqual(f.journal.pending(saved.intent), []);
  assert.throws(() => f.manager.settle(saved.request, { ...record, gateRelease: 'pending' }), /quota_release/);
  assert.equal(f.manager.settle(saved.request, record), true);
  assert.equal(f.manager.settle(saved.request, record), false);
  f.reopen();
  // A started run still counts against a pool until verified new observations.
  assert.equal(f.manager.prepare(f.proposal(f.b)).kind, 'blocked');
  assert.equal(f.spawned.size, 1);
});

test('newer account observation blocks reservation or actual launch until the shared ledger is aligned', async t => {
  const f = await setup(t, 2);
  async function limit(x) {
    const id = x.binding.route.backend.profile.profileId;
    const old = x.credentials.responses.get(id);
    x.credentials.responses.set(id, async probe => {
      const value = await old(probe);
      return { ...value, observations: value.observations.map(observation => ({ ...observation,
        sequence: observation.sequence + 1, observedAt: clock.now(), status: 'limited', resetsAt: 130,
      })) };
    });
    await x.accountManager.refresh(x.binding.route, x.agent);
  }
  const saved = await f.save(f.a);
  await limit(f.a);
  await assert.rejects(f.supervisor().start(saved.intent, { kind: 'fresh', prompt: 'not sent' }, f.audit), /quota not authorized/);
  // B still holds cached 'available' and has nominal capacity, but the
  // newly observed restriction from A must already fence the shared pool.
  assert.equal((await f.save(f.b, f.otherClient)).decision.kind, 'blocked');
  assert.equal(f.store.ledger.read(f.b.repositoryId).run, null);
  await limit(f.c);
  assert.equal((await f.save(f.c)).decision.kind, 'blocked');
  assert.equal(f.store.ledger.read(f.c.repositoryId).run, null);
  assert.equal(f.spawned.size, 0);
});
