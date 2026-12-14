import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { AccountManager } from '../src/v2/account-manager/index.ts';
import { CodexAdapter, type Invocation } from '../src/v2/codex/adapter.ts';
import type { Profile } from '../src/v2/codex/profile.ts';
import { reserveTask, beginLaunch } from '../src/v2/lifecycle.ts';
import { issue61OneShot } from '../src/v2/quota-manager/contract.ts';
import { codexInvocation, createCodexRun, OfficialCodexAccount, type CodexRunRequest } from '../src/v2/self-host/codex-account.ts';
import { nativeLocalEvidence } from '../src/v2/self-host/issue61-local-admission.ts';
import { pinPilot } from '../src/v2/self-host/plan.ts';
import { glossaryBaseBranch, glossaryIssue61, glossaryRepository } from '../src/v2/self-host/scope.ts';
import { attempt, capability, checkpointId, id, ownedFixture, queued, reservation, spec } from './fixtures/owned.ts';
import { syntheticCodexChannel, type SyntheticChannelOptions } from './fixtures/self-host-codex.ts';

const binaryIdentity = 'sha256:6d04966587a2a8e4673cb93d1e2ea42c750b272b30abfa03c69e70a32012dd53';
const release = { adapterVersion: 'codex-v2.4', protocolVersion: '0.177.4', binaryIdentity };
const credits = { hasCredits: false, balance: '0.00', unlimited: false };
const model = 'gpt-6.3-astra', effort = 'low';
const cwd = '/synthetic-private/self-host-pilot/worker/work-issue61';
const threadId = id<'thread'>(963);
function wire(t: TestContext, fault?: SyntheticChannelOptions['respond'], observation = false) {
  const { goodFacts, intent } = ownedFixture(t);
  const { backend, machineId, provider } = goodFacts;
  assert.equal(backend.kind, 'remote');
  const { account } = backend;
  const agent = { ...goodFacts.agent, ...release };
  const pools = (['short', 'week'] as const).map((window, i) => ({ ...backend.pools[0]!,
    window, externalPoolId: 'codex', accountIds: [account.id], id: id<'quotaPool'>(810 + i) }));
  const route = { ...spec.route, model, effort, backend: { ...spec.route.backend, kind: 'remote' as const,
    spend: 'included_only' as const, quotaPoolIds: pools.map(p => p.id),
    profile: { accountId: account.id, profileId: backend.profile.id, generation: 1, namespace: spec.sessionNamespace } } };
  const proof = { ...capability, ...release, route, evidenceRef: 'synthetic/not-runtime' };
  const { base, ...issue } = glossaryIssue61;
  const diff = { base, head: base, digest: 'sha256:' + createHash('sha256').update('').digest('hex') };
  const current = { ...spec, route, diff, maxInputBytes: 8192 };
  const owner = { ...intent, repositoryId: issue.repositoryId };
  const task = { ...queued, repairBudget: 0 };
  const pilot = pinPilot({ ...issue, version: 1, actorId: 'test-human', id: id(821), task, spec: current,
    repository: glossaryRepository, baseBranch: glossaryBaseBranch }, {
    machineId, slots: 1, providers: [{ id: provider.id, slots: 1 }],
    repositories: [{ id: issue.repositoryId, projectId: task.projectId, ownerEpoch: intent.ownerEpoch }],
    quota: { pools, routes: [{ route, maxCostMicros: 0, capacityMode: issue61OneShot }],
      budgets: [{ providerId: provider.id, billingScope: account.billingScope,
        accountIds: [account.id], capMicros: 0, spentMicros: 0 }] },
  });
  const auth = { ...backend.profile, credentialRef: 'managed:' + backend.profile.id + ':1', status: 'unknown' as const };
  const profile: Profile = { agent, account, auth, home: '/synthetic-private/self-host-pilot/worker/profiles/' + auth.id + '/1',
    loginSessionId: 'fake-login', proofTransport: 'app-server', proofs: [proof],
    windows: pools.map(p => ({ poolId: p.id, slot: p.window === 'short' ? 'primary' : 'secondary',
      minutes: p.window === 'short' ? 300 : 10080, limitId: 'codex', topologyRevision: p.revision })) };
  const controls = { now: 100, sequence: 0, attached: 0, before: 0, turns: 0, threads: 0 };
  const methods: string[] = [];
  const fake = (expected: Invocation) => syntheticCodexChannel(expected, { threadId,
    onRequest(method, params) {
      methods.push(method);
      if (method === 'thread/start') controls.threads++;
      if (method === 'turn/start') {
        assert.equal(controls.before, 1);
        assert.equal(params.model, model);
        assert.equal(params.effort, effort);
        assert.equal(params.serviceTierForTurn, 'default');
        controls.turns++;
      }
    },
    respond(method, result, index) {
      if (method === 'initialize') result = { ...result, userAgent: 'codex_cli_rs/0.177.4 (mock)' };
      if (method === 'account/rateLimits/read') {
        const bucket = { ...result.rateLimits as object, credits };
        result = { ...result, rateLimits: bucket, rateLimitsByLimitId: { codex: bucket } };
      }
      return (expected.purpose === 'observe') === observation && fault ? fault(method, result, index) : result;
    } });
  const host = { binary: '/never/spawn', now: () => controls.now, nextQuotaSequence: () => ++controls.sequence,
    permitted: (v: Invocation) => v.purpose === 'observe', open: async (v: Invocation) => fake(v) };
  const credential = new OfficialCodexAccount(profile, route, host, pilot);
  const manager = new AccountManager(credential, host);
  manager.register({ account, agent, namespace: auth.namespace, profileId: auth.id, method: 'official_cli' });
  const connect = () => manager.connect(route, agent);
  function request(): CodexRunRequest {
    const live = manager.forIssue61(pilot, agent, credential);
    const actual = { ...profile, auth: live.profile };
    const facts = { ...goodFacts, agent, capabilities: [proof], approvedRoute: route, observedDiff: diff,
      backend: { ...backend, ...live, pools } };
    const execution = beginLaunch(reserveTask(task, { ...attempt, spec: current },
      { ...reservation, route, ownerEpoch: intent.ownerEpoch }, facts), facts, owner);
    const expected = codexInvocation(actual, route, { cwd, spec: current, owner, pilot });
    return { execution, profile: actual, accountManager: manager, credential, owner, cwd, checkpointId,
      input: pilot.ticket.input, pilot, issue61LocalAttempt: true,
      permitted(v) { assert.deepEqual(v, expected); return true; },
      host: { now: host.now, assertCurrent() {}, beforeTurn() { controls.before++; },
        async connect(v) { assert.equal(++controls.attached, 1); assert.deepEqual(v, expected); return fake(expected); } },
    };
  }
  const runtime = { agent, provider, machineId, workerId: intent.workerId, ownerEpoch: intent.ownerEpoch,
    approvals: [], capabilities: [proof], observedAt: 90, validUntil: 120 };
  const denial = { kind: 'provider_enforced_native_paid_fallback_denied' as const, route: 'codex_native_app_server' as const,
    planKey: pilot.key, reportId: 'synthetic-spend-proof', protectedThroughPlanExpiry: true as const,
    accountId: account.id, subject: account.subject, billingScope: account.billingScope, profile: route.backend.profile,
    binaryIdentity, observedAt: 90, validUntil: 120 };
  return { pilot, profile, controls, methods, route, host, manager, credential, connect, request, runtime, denial };
}

test('Issue #61 pinned 0.177.4: one fresh Astra Low Standard turn, two slots, no generic dispatch', async t => {
  const f = wire(t);
  assert.equal((await f.connect()).status, 'authorized');
  assert.throws(() => f.manager.forDispatch(f.route, f.profile.agent), /account_binding/);
  const facts = f.manager.forIssue61(f.pilot, f.profile.agent, f.credential);
  assert.deepEqual(facts.observations.map(o => o.status), ['available', 'available']);
  assert.throws(() => nativeLocalEvidence(f.pilot, f.runtime, facts, null, 100));
  assert.throws(() => nativeLocalEvidence(f.pilot, { ...f.runtime, capabilities: [] }, facts, f.denial, 100));
  assert.deepEqual(nativeLocalEvidence(f.pilot, f.runtime, facts, f.denial, 100).denial, f.denial);
  const run = await createCodexRun(f.request());
  for await (const event of run.events) assert.ok(event);
  assert.equal((await run.completion)?.outcome.kind, 'candidate');
  assert.deepEqual(f.controls, { now: 100, sequence: 2, before: 1, threads: 1, turns: 1, attached: 1 });
  assert.equal(f.methods.filter(m => m === 'account/rateLimits/read').length, 3);
});

test('Issue #61 pinned 0.177.4: only the exact policy, fresh binding, observer, version and worker can attach', async t => {
  const f = wire(t), other = wire(t);
  await f.connect(); await other.connect();
  const req = f.request();
  assert.throws(() => f.manager.forIssue61(f.pilot, f.profile.agent, other.credential));
  assert.throws(() => f.manager.forIssue61({ ...f.pilot, key: 'other' }, f.profile.agent, f.credential));
  for (const bad of [{ ...f.pilot, key: 'changed' }, { ...f.pilot, plan: { ...f.pilot.plan, issueNumber: 62 } },
    { ...f.pilot, policy: { ...f.pilot.policy, quota: null } }]) {
    assert.throws(() => new OfficialCodexAccount(f.profile, f.route, f.host, bad));
  }
  for (const route of [{ ...f.route, model: 'other' }, { ...f.route, effort: 'medium' }]) {
    assert.throws(() => new OfficialCodexAccount(f.profile, route, f.host, f.pilot));
  }
  for (const profile of [{ ...f.profile, proofTransport: 'exec' as const },
    { ...f.profile, windows: f.profile.windows.map(w => ({...w, minutes: 300})) },
    { ...f.profile, agent: { ...f.profile.agent, protocolVersion: '0.172.0', binaryIdentity: 'sha256:' + 'b'.repeat(64) } }]) {
    assert.throws(() => new OfficialCodexAccount(profile, f.route, f.host, f.pilot));
  }
  for (const bad of [{ pilot: undefined }, { issue61LocalAttempt: undefined }, { profile: { ...req.profile, proofs: [] } },
    { owner: { ...req.owner, repositoryId: '100' } }, { credential: other.credential },
    { host: { ...req.host, beforeTurn: undefined } }, { input: { kind: 'fresh' as const, prompt: 'changed' } }]) {
    await assert.rejects(createCodexRun({ ...req, ...bad }));
  }
  const generic = new CodexAdapter({ ...req.host, nextQuotaSequence: () => 1 }, req.profile,
    { execution: req.execution, cwd, checkpointId, transport: 'app-server' });
  await assert.rejects(generic.start(f.pilot.plan.spec, req.owner, req.input));
  assert.equal(f.controls.attached, 0);
});

test('Issue #61 pinned 0.177.4: a parsed balance, allowance or catalog alone never grants current eligibility', async t => {
  for (const bad of ['catalog', 'tier', 'credit', 'bucket', 'unknown', 'weekly', 'scope', 'old version']) {
    const f = wire(t, (method, result) => {
      if (method === 'initialize' && bad === 'old version') return { ...result, userAgent: 'codex_cli_rs/0.172.0' };
      if (method === 'model/list' && bad === 'catalog') return { ...result, data: [] };
      if (method === 'model/list' && bad === 'tier') return { ...result, data: [{ model, hidden: false, defaultServiceTier: 'fast' }] };
      if (method !== 'account/rateLimits/read') return result;
      const b = result.rateLimits as Record<string, unknown>;
      if (bad === 'bucket') return { ...result, rateLimits: { ...b, limitId: 'other' } };
      if (bad === 'scope') return { ...result, accountId: null };
      if (bad === 'unknown') return { ...result, ordinaryUsageAllowed: null };
      const bucket = bad === 'weekly' ? { ...b, secondary: null } : { ...b, credits: null };
      return { ...result, rateLimits: bucket, rateLimitsByLimitId: { codex: bucket } };
    }, true);
    await f.connect();
    assert.throws(f.request, bad);
    assert.equal(f.controls.attached, 0);
  }
});

test('Issue #61 pinned 0.177.4: session-scoped final veto and no retries on lost reply', async t => {
  for (const bad of ['hello', 'tier', 'scope', 'unknown', 'window', 'paid', 'lost']) {
    const f = wire(t, (method, result, index) => {
      if (method === 'initialize' && bad === 'hello') return { ...result, userAgent: 'cli/0.177.4-beta' };
      if (method === 'thread/start' && bad === 'tier') return { ...result, serviceTier: 'fast' };
      if (method === 'turn/start' && bad === 'lost') return 'disconnect';
      if (bad === 'lost' || method !== 'account/rateLimits/read' || index !== 2) return result;
      if (bad === 'scope') return { ...result, accountId: 'other' };
      if (bad === 'unknown') return { ...result, ordinaryUsageAllowed: null };
      const b = result.rateLimits as Record<string, unknown>;
      const bucket = bad === 'window' ? { ...b, secondary: null }
        : { ...b, credits: { ...credits, hasCredits: true, balance: '1' } };
      return { ...result, rateLimits: bucket, rateLimitsByLimitId: { codex: bucket } };
    });
    await f.connect();
    await assert.rejects(createCodexRun(f.request()), /codex_dispatch_unconfirmed/);
    assert.equal(f.controls.turns, bad === 'lost' ? 1 : 0, bad);
    assert.equal(f.controls.attached, 1);
  }
});
