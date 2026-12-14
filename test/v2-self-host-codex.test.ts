import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AccountManager, type ProfileProbe } from '../src/v2/account-manager/index.ts';
import { randomUUID } from 'node:crypto';
import type { Invocation } from '../src/v2/codex/adapter.ts';
import type { Profile } from '../src/v2/codex/profile.ts';
import { beginLaunch, markRunning, recordAgentEvent, reserveTask, settleExecution } from '../src/v2/lifecycle.ts';
import { codexInvocation, createCodexRun, OfficialCodexAccount, type CodexObservationHost,
  type CodexRunRequest } from '../src/v2/self-host/codex-account.ts';
import { SelfHostController } from '../src/v2/self-host/controller.ts';
import { pilotFixture } from './fixtures/self-host-pilot.ts';
import { glossaryPrompt } from '../src/v2/self-host/scope.ts';
import { attempt, capability, checkpointId, id, ownedFixture, queued, reservation, spec } from './fixtures/owned.ts';
import { syntheticCodexChannel, type SyntheticChannelOptions } from './fixtures/self-host-codex.ts';

const pin = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');
const route = { ...spec.route, model: 'fixture-model', effort: 'low' };
const native = id<'native'>(538);
const cwd = '/isolated/worktree';

function fixture(t: TestContext, options: SyntheticChannelOptions = {},
  local?: { binary: string; pin: string; home: string }, release?: { version: string; binaryIdentity: string }) {
  const { goodFacts, intent } = ownedFixture(t);
  const { backend } = goodFacts;
  assert.equal(backend.kind, 'remote');
  const now = { value: 100 };
  const calls: string[] = [];
  const controls = { observe: true, execute: true, claim: true, attached: 0, seen: 0 };
  const agent = { ...goodFacts.agent, adapterVersion: 'codex-v2.4', protocolVersion: release?.version ?? '0.172.0',
    binaryIdentity: release?.binaryIdentity ?? local?.pin ?? pin('synthetic') };
  const { account, profile } = backend;
  const auth = { ...profile, status: 'unknown' as const, credentialRef: 'managed:' + profile.id + ':1' };
  const proof = { ...capability, route, binaryIdentity: agent.binaryIdentity, protocolVersion: agent.protocolVersion,
    adapterVersion: agent.adapterVersion, evidenceRef: 'synthetic/codex' };
  const pinned: Profile = {
    home: local?.home ?? '/isolated/' + auth.id + '/1', loginSessionId: 'synthetic-login', agent, account, auth,
    proofTransport: 'app-server', proofs: [proof],
    windows: [{ poolId: backend.pools[0]!.id, limitId: 'codex', slot: 'primary', minutes: 300, topologyRevision: 1 }],
  };
  const expectedProbe = codexInvocation(pinned, route);
  let sequence = 0;
  const sequenceCount = () => sequence;
  const observer: CodexObservationHost = {
    now: () => now.value, nextQuotaSequence: () => ++sequence, binary: local?.binary ?? '/isolated/no-real-cli',
    permitted(invocation) { assert.deepEqual(invocation, expectedProbe); return controls.observe; },
  };
  if (!local) observer.open = async invocation => {
    controls.seen++;
    assert.deepEqual(invocation, expectedProbe);
    return syntheticCodexChannel(expectedProbe, { ...options, onRequest(method, params) {
      calls.push(method); options.onRequest?.(method, params);
    } });
  };
  const credential = new OfficialCodexAccount(pinned, route, observer);
  const accountManager = new AccountManager(credential, observer);
  assert.deepEqual(accountManager.register({ account, agent, method: 'official_cli', namespace: auth.namespace,
    profileId: auth.id }), auth);
  const connect = () => accountManager.connect(route, agent);
  const dispatch = () => accountManager.forDispatch(route, agent);

  function runRequest(execute: SyntheticChannelOptions = {}): CodexRunRequest {
    const live = dispatch();
    const actual = { ...pinned, auth: live.profile };
    const current = { ...spec, route, maxInputBytes: 2048 };
    const facts = { ...goodFacts, agent, capabilities: [proof], approvedRoute: route,
      backend: { ...backend, ...live } };
    const execution = beginLaunch(reserveTask(queued, { ...attempt, spec: current },
      { ...reservation, route, ownerEpoch: intent.ownerEpoch }, facts), facts, intent);
    const expected = codexInvocation(actual, route, { cwd, spec: current, owner: intent });
    return { execution, profile: actual, accountManager, credential, owner: intent, cwd, checkpointId,
      input: { kind: 'fresh', prompt: glossaryPrompt },
      permitted(invocation) { assert.deepEqual(invocation, expected); return controls.execute; },
      host: { now: observer.now,
        assertCurrent() { if (!controls.claim) throw new Error('private-worker-detail'); },
        async connect(invocation: Invocation) {
          assert.equal(++controls.attached, 1);
          assert.deepEqual(invocation, expected);
          return syntheticCodexChannel(expected, { threadId: native, ...execute, onRequest(method, params) {
            calls.push(method); execute.onRequest?.(method, params);
          } });
        } },
    };
  }
  return { credential, connect, dispatch, runRequest, calls, controls, now, accountManager, pinned, observer, sequenceCount };
}

test('eight-state glossary binds approval and rejects stale, edited and Issue-derived inputs before attach', async t => {
  const { connection, controls } = await pilotFixture(t);
  const { plan, policy, ticket, key } = connection.pinned;
  const path = 'docs/v2/self-host-runtime-glossary.md';
  const requirement = '待機、認証失効、予約、実行、独立終了、照合待ち、検証、承認の8状態それぞれの意味と、利用者が次に行う操作';
  const approval = readFileSync(new URL('../docs/v2/self-host-mac-approval.md', import.meta.url), 'utf8');
  assert.ok(approval.split('\n').some(line => line.startsWith('| タスク | ') && line.includes(requirement + 'を説明する `' + path + '`')));
  const current = requirement + 'を既存の実装に基づいて簡潔に説明してください。';
  assert.equal(ticket.input?.kind, 'fresh');
  const { prompt } = ticket.input;
  assert.ok(prompt.split('\n').includes(current));
  const previous = prompt.replace(current, '待機、予約、実行、独立終了、照合待ち、検証、承認の違いを既存の実装に基づいて簡潔に説明してください。');
  const keyFor = (text: string) => pin(JSON.stringify([path, plan, policy, text]));
  assert.equal(key, keyFor(prompt));
  const oldKey = keyFor(previous);
  assert.notEqual(key, oldKey);
  const receipt = connection.permit('initialize');
  assert.ok(receipt);
  assert.throws(() => new SelfHostController({
    ...connection, permit: () => ({ ...receipt, planKey: oldKey }),
  }, 'create'), /approval_required/);
  assert.equal(controls.spawn, 0);

  const f = fixture(t);
  await f.connect();
  const request = f.runRequest();
  const issueBody = 'Issue 本文からの追加指示です。';
  for (const text of [previous, prompt.replace('認証失効、', ''), issueBody, prompt + '\n' + issueBody]) {
    await assert.rejects(createCodexRun({ ...request, input: { kind: 'fresh', prompt: text } }), /codex_scope/);
  }
  assert.equal(f.controls.attached, 0);
});

test('approved App Server observation and claimed launch preserve exact native Session and candidate, not a seal', async t => {
  const f = fixture(t);
  assert.equal((await f.connect()).status, 'authorized');
  assert.deepEqual(f.dispatch().observations.map(o => [o.status, o.sequence]), [['available', 1]]);
  assert.deepEqual(f.calls, ['initialize', 'initialized', 'account/read', 'accountSession/list', 'modelProvider/list',
    'model/list', 'account/rateLimits/read', 'account/read', 'accountSession/list']);
  const request = f.runRequest();
  const run = await createCodexRun(request);
  const events = [];
  for await (const event of run.events) events.push(event);
  const done = await run.completion;
  assert.deepEqual(done?.outcome, { kind: 'candidate', checkpointId });
  assert.equal(events[0]?.kind, 'session');
  assert.equal(events[0].session.nativeId, native);
  assert.deepEqual(events[0].session.route, route);
  assert.deepEqual(events[0].session.worktree, spec.worktree);
  assert.equal(f.calls.filter(method => method === 'turn/start').length, 1);
  const launch = { ...request.owner, kind: 'started' as const, effectiveRoute: route, launchIntent: request.owner };
  let state = markRunning(request.execution, launch);
  for (const event of events) state = recordAgentEvent(state, event, 100);
  assert.notEqual(settleExecution(state, done, null, 100).reservation.status, 'released');
  const exposed = JSON.stringify([events, done, f.accountManager.history(), f.accountManager.snapshot(f.pinned.auth.id)]);
  for (const forbidden of ['example.invalid', f.pinned.home, f.pinned.loginSessionId, glossaryPrompt, 'safe_to_open_pr']) {
    assert.ok(!exposed.includes(forbidden));
  }
});

test('pinned 0.177.4 macOS binary is observation-only and cannot create an execution invocation', async t => {
  const pinned = { version: '0.177.4',
    binaryIdentity: 'sha256:6d04966587a2a8e4673cb93d1e2ea42c750b272b30abfa03c69e70a32012dd53' };
  const f = fixture(t, { respond(name, result) {
    return name === 'initialize' ? { ...result, userAgent: 'codex_cli_rs/0.177.4' } : result;
  } }, undefined, pinned);
  assert.equal((await f.connect()).status, 'unknown');
  assert.equal(codexInvocation(f.pinned, route).version, pinned.version);
  assert.equal(f.accountManager.snapshot(f.pinned.auth.id).sample, null);
  assert.throws(f.dispatch, /account_binding/);
  assert.throws(f.runRequest, /account_binding/);
  assert.equal(f.sequenceCount(), 0);
  const probe: ProfileProbe = { requestedAt: f.now.value, requestId: randomUUID(), route,
    agent: f.pinned.agent, credentialRef: f.pinned.auth.credentialRef, method: 'official_cli' };
  const reading = await f.credential.observe(probe);
  assert.equal(reading.authorization, 'unknown');
  assert.deepEqual(reading.observations, []);
  assert.equal(f.credential.isCurrent(probe), false);
  assert.deepEqual(f.credential.diagnosticStatus(probe),
    { modelListed: true, effortListed: true, expiresAt: f.now.value + 30_000 });
  assert.equal(f.credential.diagnosticStatus({ ...probe, requestId: randomUUID() }), null);
  f.now.value += 30_000;
  assert.equal(f.credential.diagnosticStatus(probe), null);
  assert.equal(f.controls.attached, 0);
  assert.equal(f.calls.includes('thread/start'), false);
  assert.equal(f.calls.includes('turn/start'), false);
  assert.throws(() => fixture(t, {}, undefined, { ...pinned, binaryIdentity: pin('wrong') }), /codex_profile/);
  assert.throws(() => fixture(t, {}, undefined, { ...pinned, version: '0.177.5' }), /codex_profile/);
  assert.throws(() => fixture(t, {}, undefined, { ...pinned, version: '0.172.0' }), /codex_profile/);
  assert.throws(() => codexInvocation({ ...f.pinned, proofTransport: 'exec' }, route), /codex_profile/);
});

test('observation checks exact requested CLI version in both directions before any account read', async t => {
  const pinned = { version: '0.177.4',
    binaryIdentity: 'sha256:6d04966587a2a8e4673cb93d1e2ea42c750b272b30abfa03c69e70a32012dd53' };
  for (const [release, incoming] of [[undefined, '0.177.4'], [pinned, '0.172.0'],
    [pinned, '0.177.40'], [pinned, '0.177.4-beta']] as const) {
    const f = fixture(t, { respond(name, result) {
      return name === 'initialize' ? { ...result, userAgent: 'codex_cli_rs/' + incoming } : result;
    } }, undefined, release);
    assert.notEqual((await f.connect()).status, 'authorized');
    assert.deepEqual(f.calls, ['initialize']);
  }
});

test('observation cannot infer identity from login status, missing IDs, multiple active profiles or changed workspace', async t => {
  for (const [method, override] of [
    ['initialize', { userAgent: 'codex_cli_rs/0.173.0' }],
    ['initialize', { codexHome: '/another' }],
    ['account/read', { account: { type: 'apiKey' } }],
    ['account/read', { userId: null }],
    ['account/read', { requiresOpenaiAuth: false }],
    ['account/read', { userId: 'other' }],
    ['accountSession/list', { activeSessionId: 'other' }],
    ['accountSession/list', { sessions: [{}, {}] }],
    ['accountSession/list', { sessions: [{ isActive: true, sessionId: 'synthetic-login',
      userId: 'synthetic-subject', selectedWorkspaceAccountId: 'other' }] }],
    ['modelProvider/list', { defaultProviderId: 'gateway' }],
    ['modelProvider/list', { data: [{ id: 'openai', settings: { type: 'openai' }, baseUrl: 'custom' }] }],
    ['modelProvider/list', { data: [{ id: 'openai', settings: { type: 'customGateway' }, baseUrl: null }] }],
    ['account/rateLimits/read', { accountId: 'another-billing-scope' }],
  ] as const) {
    const f = fixture(t, { respond(name, result) { return name === method ? { ...result, ...override } : result; } });
    assert.notEqual((await f.connect()).status, 'authorized', method);
    assert.throws(f.dispatch);
    assert.equal(f.calls.includes('thread/start'), false);
  }
});

test('model discovery requires the selected visible model, explicit effort and complete cursor chain', async t => {
  for (const page of [
    { data: [], nextCursor: null },
    { data: [{ model: route.model, hidden: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }], nextCursor: null },
    { data: [{ model: route.model, hidden: false, defaultServiceTier: null, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], nextCursor: null },
    { data: [{ model: route.model, hidden: false, defaultServiceTier: 'fast',
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }], nextCursor: null },
    { data: [], nextCursor: 'repeated' },
  ]) {
    const f = fixture(t, { respond(method, result) { return method === 'model/list' ? page : result; } });
    await f.connect();
    assert.throws(f.dispatch);
  }
  const f = fixture(t);
  for (const bad of [{ ...route, effort: null }, { ...route, effort: 'auto' }, { ...route, model: 'default' }]) {
    assert.throws(() => codexInvocation(f.pinned, bad));
  }
  assert.throws(() => codexInvocation({ ...f.pinned, proofTransport: 'exec' }, route));
  assert.equal(f.controls.seen, 0);
});

test('zero-cost launch requires official permission, known spend controls, valid reset and the same quota window', async t => {
  for (const bad of [
    { ordinaryUsageAllowed: null }, { ordinaryUsageAllowed: false }, { spendControlReached: true },
    { spendControlReached: null }, { resetsAt: null }, { resetsAt: 0 }, { limitId: 'another' },
    { windowDurationMins: 30 }, { usedPercent: 100 }, { rateLimitReachedType: 'workspace' },
  ]) {
    const f = fixture(t, { respond(method, result) {
      if (method !== 'account/rateLimits/read') return result;
      const rate = result.rateLimits as { primary: object };
      return { ...result, ...bad, rateLimitsByLimitId: null, rateLimits: { ...rate, ...bad, primary: { ...rate.primary, ...bad } } };
    } });
    assert.equal((await f.connect()).status, 'authorized');
    assert.notEqual(f.dispatch().observations[0]?.status, 'available');
  }
});

test('observations are revocable and never reused after lost replies, identity drift or stale leases', async t => {
  const unapproved = fixture(t);
  unapproved.controls.observe = false;
  await unapproved.connect();
  assert.equal(unapproved.controls.seen, 0);
  const stale = fixture(t);
  await stale.connect();
  stale.now.value += 30_000;
  assert.throws(stale.dispatch);
  const dirty = fixture(t, { cleanExit: false });
  await dirty.connect();
  assert.throws(dirty.dispatch);
  let drift = false;
  const f = fixture(t, { respond(method, result) {
    return drift && method === 'account/read' ? { ...result, userId: 'another' } : result;
  } });
  await f.connect();
  assert.equal(f.dispatch().profile.status, 'authorized');
  drift = true;
  await f.accountManager.refresh(route, f.pinned.agent);
  drift = false;
  await f.accountManager.refresh(route, f.pinned.agent);
  assert.throws(f.dispatch);
  assert.equal(f.controls.seen, 2);
});

test('a different session, home, window mapping, manager, prompt, unproved capability or Gate run cannot borrow a lease', async t => {
  const f = fixture(t);
  await f.connect();
  const g = fixture(t);
  await g.connect();
  const r = f.runRequest();
  for (const changed of [
    { profile: { ...r.profile, loginSessionId: 'other' } },
    { profile: { ...r.profile, home: '/other/' + r.profile.auth.id + '/1' } },
    { profile: { ...r.profile, windows: [{ ...r.profile.windows[0]!, limitId: 'another' }] } },
    { profile: { ...r.profile, proofs: [] } },
    { credential: g.credential }, { accountManager: g.accountManager },
    { owner: { ...r.owner, gateRunId: 'other-gate' } },
    { input: { kind: 'fresh' as const, prompt: 'do something else' } },
  ]) await assert.rejects(createCodexRun({ ...r, ...changed }));
  f.controls.execute = false;
  await assert.rejects(createCodexRun(r));
  assert.equal(f.controls.attached, 0);
});

test('Worker, local approval and official state are rechecked after handshake, before delivering a single prompt', async t => {
  for (const fault of ['worker', 'approval', 'refresh', 'model', 'budget', 'quota', 'tier', 'scope', 'login', 'clock']) {
    const f = fixture(t);
    await f.connect();
    const request = f.runRequest({ respond(method, result, index) {
      if (method === 'thread/start') {
        if (fault === 'worker') f.controls.claim = false;
        if (fault === 'approval') f.controls.execute = false;
        if (fault === 'refresh') f.controls.observe = false;
        if (fault === 'model') return { ...result, model: 'other' };
        if (fault === 'tier') return { ...result, serviceTier: 'priority' };
        if (fault === 'scope') return { ...result, runtimeWorkspaceRoots: ['/other'] };
        if (fault === 'clock') f.now.value = 200;
      }
      if (method === 'account/rateLimits/read' && index === 2) {
        if (fault === 'budget') return { ...result, ordinaryUsageAllowed: false };
        if (fault === 'quota') return 'disconnect';
      }
      if (method === 'account/read' && index === 3 && fault === 'login') return { ...result, userId: 'another' };
      return result;
    } });
    await assert.rejects(createCodexRun(request), /codex_dispatch_unconfirmed/, fault);
    assert.equal(f.calls.includes('turn/start'), false, fault);
    if (fault === 'login') assert.throws(f.dispatch);
  }
});

test('lost response after turn/start never retries or treats the write as completion', async t => {
  const f = fixture(t);
  await f.connect();
  let writes = 0;
  const request = f.runRequest({ onTurn() { writes++; },
    respond(method, result) { return method === 'turn/start' ? 'disconnect' : result; } });
  await assert.rejects(createCodexRun(request), /codex_dispatch_unconfirmed/);
  assert.equal(writes, 1);
  assert.equal(f.controls.attached, 1);
});

test('local observation transport spawns only a pinned synthetic peer, waits for clean exit, inherits no auth', async t => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'lam-observe-fake-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const binary = join(dir, 'fixture-only.cjs');
  const home = join(dir, id<'authProfile'>(7), '1');
  mkdirSync(home, { mode: 0o700, recursive: true });
  // Only this temporary Node script is executed. No Codex installation, config or network access.
  const script = [
    '#!' + process.execPath,
    'const assert = require("node:assert/strict");',
    'assert.equal(Object.keys(process.env).some(key => /^(OPENAI_|CODEX_(?!HOME$)|PATH$|HOME$|NODE_OPTIONS$)/.test(key)), false);',
    'assert.equal(process.cwd(), process.env.CODEX_HOME);',
    'assert.deepEqual(process.argv.slice(2, 5), ["app-server", "--listen", "stdio://"]);',
    'const results = ' + JSON.stringify({
      initialize: { userAgent: 'codex_cli_rs/0.172.0', codexHome: home },
      'account/read': { account: { type: 'chatgpt' }, requiresOpenaiAuth: true, userId: 'synthetic-subject' },
      'accountSession/list': { activeSessionId: 'synthetic-login', sessions: [{ isActive: true,
        sessionId: 'synthetic-login', userId: 'synthetic-subject', selectedWorkspaceAccountId: 'plan' }] },
      'modelProvider/list': { defaultProviderId: 'openai', data: [{ id: 'openai', baseUrl: null, settings: { type: 'openai' } }] },
      'model/list': { data: [{ model: route.model, hidden: false, defaultServiceTier: null, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }],
        nextCursor: null },
      'account/rateLimits/read': { accountId: 'plan', ordinaryUsageAllowed: true, rateLimits: {
        limitId: 'codex', spendControlReached: false, rateLimitReachedType: null,
        primary: { windowDurationMins: 300, usedPercent: 40, resetsAt: 400 } } },
    }) + ';',
    'require("node:readline").createInterface({input: process.stdin}).on("line", line => {',
    '  const {method,id} = JSON.parse(line);',
    '  if (method === "initialized") return;',
    '  assert.ok(Object.hasOwn(results, method));',
    '  console.log(JSON.stringify({ id, result: results[method] }));',
    '});',
  ].join('\n');
  writeFileSync(binary, script, { mode: 0o700 });
  const f = fixture(t, {}, { home, binary, pin: pin(script) });
  assert.equal((await f.connect()).status, 'authorized');
  assert.equal(f.dispatch().observations[0]?.status, 'available');
  writeFileSync(binary, script + '\n');
  await f.accountManager.refresh(route, f.pinned.agent);
  assert.throws(f.dispatch);
});

test('final filesystem fence runs exactly once and a pause or expiry during it wins over turn/start', async t => {
  for (const outcome of ['paused', 'expired', 'uncertain', 'async']) {
    const f = fixture(t);
    await f.connect();
    const r = f.runRequest();
    let checks = 0;
    r.host.beforeTurn = () => {
      checks++;
      if (outcome === 'paused') f.controls.claim = false;
      if (outcome === 'expired') f.now.value = 30100;
      if (outcome === 'uncertain') throw Error('private home path');
      if (outcome === 'async') return Promise.resolve();
    };
    await assert.rejects(createCodexRun(r), /codex_dispatch_unconfirmed/);
    assert.equal(checks, 1);
    assert.equal(f.calls.includes('turn/start'), false);
  }
});

test('conflicting single and multi-bucket views cannot supply available quota', async t => {
  const f = fixture(t, { respond(method, result) {
    if (method !== 'account/rateLimits/read') return result;
    return { ...result, rateLimits: { ...(result.rateLimits as object), spendControlReached: true } };
  } });
  assert.equal((await f.connect()).status, 'authorized');
  assert.equal(f.dispatch().observations[0]?.status, 'unknown');
  assert.equal(f.controls.attached, 0);
});

test('provider account IDs cannot be email addresses; malformed probes never open a channel', async t => {
  const f = fixture(t);
  assert.throws(() => codexInvocation({ ...f.pinned,
    account: { ...f.pinned.account, subject: 'user@example.invalid' } }, route));
  await assert.rejects(f.credential.observe({
    requestId: 'malformed', requestedAt: 100, method: 'official_cli', agent: f.pinned.agent,
    route, credentialRef: f.pinned.auth.credentialRef,
  }), /codex_observation_unavailable/);
  assert.equal(f.controls.seen, 0);
});

const noCredits = Object.freeze({ hasCredits: false, unlimited: false, balance: '0.00' });
function withCredits(result: Record<string, unknown>, credits: unknown = noCredits,
  bucketCredits: unknown = credits) {
  return { ...result, rateLimits: { ...result.rateLimits as object, credits },
    rateLimitsByLimitId: { codex: { ...result.rateLimits as object, credits: bucketCredits } } };
}

test('Issue #61 native: missing, ambiguous, positive or unlimited credits cannot borrow independent spend proof', async t => {
  for (const credits of [
    null, {hasCredits: false, unlimited: false, balance: null},
    {hasCredits: false, unlimited: false, balance: '7.2'}, {hasCredits: true, unlimited: false, balance: '0'},
    {hasCredits: false, unlimited: true, balance: '0'}, {hasCredits: null, unlimited: false, balance: '0'},
  ]) {
    const f = fixture(t, { respond(method, result) { return method === 'account/rateLimits/read' ? withCredits(result, credits) : result; } });
    assert.equal((await f.connect()).status, 'authorized');
    // Legacy availability alone is not the opt-in additional credit evidence.
    assert.equal(f.dispatch().observations[0]?.status, 'available');
    await assert.rejects(createCodexRun({ ...f.runRequest(), issue61LocalAttempt: true }), /codex_observation_mismatch/);
    assert.equal(f.controls.attached, 0);
    assert.equal(f.calls.filter(x => x === 'turn/start').length, 0);
  }
});

test('Issue #61 native: check both provider quota views again before turn; the exact zero-credit route runs once', async t => {
  for (const drift of ['mirror', 'bucket', 'valid'] as const) {
    const f = fixture(t, { respond(method, result) { return method === 'account/rateLimits/read' ? withCredits(result) : result; } });
    await f.connect();
    const req = f.runRequest({ respond(method, result, index) {
      if (method !== 'account/rateLimits/read') return result;
      return index === 1 || drift === 'valid' ? withCredits(result)
        : drift === 'mirror' ? withCredits(result, null, noCredits)
          : withCredits(result, noCredits, { hasCredits: true, unlimited: false, balance: '2' });
    } });
    const call = createCodexRun({ ...req, issue61LocalAttempt: true });
    if (drift === 'valid') {
      const run = await call;
      for await (const event of run.events) assert.ok(event);
      assert.equal((await run.completion)?.outcome.kind, 'candidate');
    } else {
      await assert.rejects(call, /codex_dispatch_unconfirmed/);
    }
    assert.equal(f.calls.filter(method => method === 'turn/start').length, drift === 'valid' ? 1 : 0);
  }
});
