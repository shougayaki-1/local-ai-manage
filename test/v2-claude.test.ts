import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { SyntheticClaudeAdapter, claudeSupport } from '../src/v2/claude/adapter.ts';
import type { ClaudeFixtureHost, ClaudeFrame, ClaudeProfile, ClaudeRequest, SyntheticConnection } from '../src/v2/claude/adapter.ts';
import { beginLaunch, reserveTask } from '../src/v2/lifecycle.ts';
import type { DispatchFacts } from '../src/v2/authority.ts';
import type { ExecutionOwner, Session } from '../src/v2/model.ts';
import type { StartInput } from '../src/v2/ports.ts';
import { deferred } from '../src/v2/fakes.ts';
import { id, ownedFixture, queued, checkpointId, savedSession, capability } from './fixtures/owned.ts';

async function collect<T>(items: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const value of items) values.push(value);
  return values;
}

function fixture(t: TestContext, slot = 1, resume = false, transport: ClaudeProfile['transport'] = 'sdk') {
  const { goodFacts: f, execution: initial, intent } = ownedFixture(t);
  const accountId = id<'account'>(100 + slot);
  const profileId = id<'authProfile'>(200 + slot);
  const namespace = 'synthetic-' + slot;
  const agent = { ...f.agent, kind: 'claude_code' as const };
  const identity = { ...f.backend.identity, subject: 'subject-' + slot };
  const profile = { accountId, profileId, namespace, generation: 1 };
  const route = { ...f.approvedRoute, effort: null, backend: { ...f.approvedRoute.backend, profile } };
  const proofs = (['execute', 'native_resume', 'cancel'] as const).map((operation, i) => ({
    ...capability, id: id<'capability'>(300 + i), operation, route,
  }));
  const nativeId = id<'native'>(400 + slot);
  const source: Session = { ...savedSession, createdBy: id<'attempt'>(500), nativeId, route, namespace };
  const spec = { ...initial.attempt.spec, route, sessionNamespace: namespace,
    intent: resume ? { kind: 'native_resume' as const, sessionId: source.id } : { kind: 'fresh' as const } };
  let facts: DispatchFacts = { ...f, agent, approvedRoute: route, capabilities: proofs,
    continuation: resume ? { kind: 'native_resume', session: source } : { kind: 'fresh' },
    backend: { ...f.backend, identity, account: { ...f.backend.account, id: accountId, subject: identity.subject },
      profile: { ...f.backend.profile, id: profileId, accountId, namespace },
      pools: f.backend.pools.map(p => ({ ...p, accountIds: [accountId] })) } };
  const execution = beginLaunch(reserveTask({ ...queued, sessionId: resume ? source.id : null },
    { ...initial.attempt, spec }, { ...initial.reservation, route }, facts), facts, intent);
  const owner: ExecutionOwner = { workerId: intent.workerId, reservationId: intent.reservationId,
    attemptId: intent.attemptId, ownerEpoch: intent.ownerEpoch, fence: intent.fence };
  const input: StartInput = resume ? { kind: 'native_resume', nativeId, prompt: 'synthetic-prompt' }
    : { kind: 'fresh', prompt: 'synthetic-prompt' };
  const frames: ClaudeFrame[] = [
    { type: 'system', subtype: 'init', session_id: nativeId, model: route.model },
    { type: 'assistant', session_id: nativeId },
    { type: 'result', subtype: 'success', is_error: false, session_id: nativeId },
  ];
  const targets: SyntheticConnection['actual'][] = [];
  const requests: ClaudeRequest[] = [];
  const overrides: Partial<SyntheticConnection> = {};
  const host: ClaudeFixtureHost = {
    mode: 'synthetic', now: () => 100, current: () => facts,
    async inspect(actual) {
      targets.push(actual);
      return { actual, savedSession: resume ? source : null, method: 'claude_ai', identity, billing: 'included_only', autoPurchase: false, models: [route.model],
        async *query(request) { requests.push(request); yield* frames; },
        async interrupt() {}, ...overrides };
    },
  };
  const config = { transport, agent, route, identity, proofs };
  const adapter = new SyntheticClaudeAdapter(host, config, { execution, checkpointId });
  return { host, adapter, config, execution, owner, input, spec, source, route, targets, requests, overrides, frames,
    start: () => adapter.start(spec, owner, input), update: (change: Partial<DispatchFacts>) => { facts = { ...facts, ...change }; } };
}

test('two SDK profiles bind distinct config directories, identities and native sessions', async t => {
  const a = fixture(t), b = fixture(t, 2, true);
  const [fresh, resumed] = await Promise.all([a.start(), b.start()]);
  assert.notDeepEqual(a.targets[0]!.env, b.targets[0]!.env);
  assert.deepEqual(Object.keys(a.targets[0]!.env), ['CLAUDE_CONFIG_DIR']);
  assert.equal(a.requests[0]!.resume, undefined);
  assert.equal(b.requests[0]!.resume, b.source.nativeId);
  assert.deepEqual(b.requests[0]!.tools, []);
  for (const run of [fresh, resumed]) {
    const complete = await run.completion;
    assert.deepEqual(complete?.outcome, { kind: 'candidate', checkpointId });
    assert.equal(complete.sequence, 3);
    const events = await collect(run.events);
    assert.deepEqual(events.map(e => [e.kind, e.sequence]), [['session', 1], ['progress', 2]]);
    assert.deepEqual(await collect(run.events), events);
    assert.doesNotMatch(JSON.stringify(events), /synthetic-prompt/);
    if (run === resumed) assert.deepEqual(events[0], { ...events[0], session: { ...b.source, status: 'active' } });
  }
  assert.deepEqual(await a.adapter.observeIdentity(b.route), { status: 'unknown' });
  await assert.rejects(a.start());
});

test('CLI identity is not SDK authorization, and unsupported is distinct from missing evidence', async t => {
  const cli = fixture(t, 1, false, 'cli');
  assert.deepEqual(await cli.adapter.observeIdentity(cli.route), cli.config.identity);
  assert.ok((await cli.adapter.discover(cli.route)).every(c => c.status === 'unsupported'));
  await assert.rejects(cli.start());
  assert.equal(cli.requests.length, 0);
  const f = fixture(t);
  assert.deepEqual((await f.adapter.discover(f.route)).map(c => c.status), ['supported', 'supported', 'supported', 'unsupported']);
  assert.ok((await f.adapter.discover({ ...f.route, effort: 'high' })).every(c => c.status === 'unsupported'));
  assert.equal(claudeSupport.sdk.quota, 'unsupported');
  assert.deepEqual(await f.adapter.observeQuota(f.route), []);
  f.overrides.identity = { status: 'unknown' };
  assert.equal((await f.adapter.discover(f.route))[0]!.status, 'unknown');
});

test('Console, ambient API key, unverified billing, profile drift and additional spend never dispatch', async t => {
  const other = fixture(t, 2);
  await other.adapter.observeIdentity(other.route);
  const variants: Partial<SyntheticConnection>[] = [{ method: 'console' }, { method: 'api_key' },
    { actual: other.targets[0] }, { identity: other.config.identity }, { billing: 'metered' }, { billing: 'unknown' },
    { models: [] }, { autoPurchase: true }];
  for (const change of variants) {
    const f = fixture(t);
    Object.assign(f.overrides, change);
    await assert.rejects(f.start());
    assert.equal(f.requests.length, 0);
  }
  const f = fixture(t);
  assert.throws(() => new SyntheticClaudeAdapter(f.host, { ...f.config, route: { ...f.route,
    backend: { ...f.route.backend, spend: 'explicit_budget' } } }));
});

test('owner, resume ID, worktree, admission and pause changes are checked before query', async t => {
  const f = fixture(t, 1, true);
  await assert.rejects(f.adapter.start(f.spec, { ...f.owner, fence: 'other' }, f.input));
  await assert.rejects(f.adapter.start(f.spec, f.owner, { ...f.input, kind: 'native_resume', nativeId: id(999) }));
  await assert.rejects(f.adapter.start({ ...f.spec, worktree: { ...f.spec.worktree, identity: 'other' } }, f.owner, f.input));
  assert.equal(f.targets.length, 0);
  const starting = f.start();
  f.update({ globallyPaused: true });
  await assert.rejects(starting);
  assert.equal(f.requests.length, 0);
  const expired = fixture(t);
  expired.host.now = () => 150;
  await assert.rejects(expired.start());
});

test('only matching owner can interrupt and acknowledgment never fabricates completion', async t => {
  const f = fixture(t);
  const stop = deferred<void>();
  let calls = 0;
  f.overrides.query = async function* () { yield f.frames[0]!; await stop.promise; };
  f.overrides.interrupt = async () => { calls++; stop.resolve(); };
  const run = await f.start();
  await assert.rejects(f.adapter.cancel({ ...f.owner, ownerEpoch: 'old' }));
  await f.adapter.cancel(f.owner);
  assert.equal(calls, 1);
  assert.equal(await run.completion, null);
});

test('contradictions and truncated streams never authorize a candidate; credit errors never imply quota', async t => {
  for (const fault of ['wrong-model', 'wrong-session', 'truncated', 'duplicate', 'credits', 'interrupted']) {
    const f = fixture(t, 1, true);
    const session_id = f.source.nativeId;
    if (fault === 'wrong-model') f.frames[0] = { type: 'system', subtype: 'init', session_id, model: 'other' };
    if (fault === 'wrong-session') f.frames[1] = { type: 'assistant', session_id: id(700) };
    if (fault === 'truncated') f.frames.pop();
    if (fault === 'duplicate') f.frames.push(f.frames[2]!);
    if (fault === 'credits') f.frames[2] = { type: 'rate_limit_event', session_id, errorCode: 'credits_required' };
    if (fault === 'interrupted') f.frames[2] = { type: 'result', subtype: 'interrupted', session_id, is_error: true };
    const complete = await (await f.start()).completion;
    if (fault === 'credits') {
      assert.ok(complete?.outcome.kind === 'failed');
      assert.equal(complete.outcome.error.kind, 'billing_blocked');
    } else if (fault === 'interrupted') assert.equal(complete?.outcome.kind, 'interrupted');
    else assert.equal(complete, null);
  }
});

test('stale native session evidence and missing quota observations cannot release a prompt', async t => {
  const f = fixture(t, 1, true);
  f.overrides.savedSession = { ...f.source, namespace: 'changed' };
  await assert.rejects(f.start());
  assert.equal(f.requests.length, 0);
  const g = fixture(t);
  const facts = g.host.current(g.owner);
  assert.equal(facts.backend.kind, 'remote');
  g.update({ backend: { ...facts.backend, observations: [] } });
  await assert.rejects(g.start(), /quota/);
  assert.equal(g.targets.length, 0);
  assert.equal(g.requests.length, 0);
});

test('invalid discovery data and inspection failures do not leak diagnostics or dispatch', async t => {
  const f = fixture(t);
  // A malformed string would permit substring matching via String.includes.
  Object.assign(f.overrides, { models: 'other-' + f.route.model });
  assert.ok((await f.adapter.discover(f.route)).every(c => c.status !== 'supported'));
  await assert.rejects(f.start(), /claude_start_unverified/);
  assert.equal(f.requests.length, 0);
  const g = fixture(t);
  g.host.inspect = async () => { throw new Error('synthetic private diagnostic'); };
  assert.deepEqual(await g.adapter.observeIdentity(g.route), { status: 'unknown' });
  await assert.rejects(g.start(), { message: 'claude_start_unverified' });
  assert.equal(g.requests.length, 0);
});

test('a second caller cannot race admission while profile inspection is pending', async t => {
  const f = fixture(t);
  const ready = deferred<void>();
  const inspect = f.host.inspect;
  f.host.inspect = async target => { await ready.promise; return inspect(target); };
  const first = f.start();
  await assert.rejects(f.start());
  ready.resolve();
  assert.equal((await (await first).completion)?.outcome.kind, 'candidate');
  assert.equal(f.requests.length, 1);
});

test('identity drift during async inspection and missing interrupt support fail closed', async t => {
  for (const fault of ['auth', 'interrupt', 'query']) {
    const f = fixture(t);
    const inspect = f.host.inspect;
    f.host.inspect = async target => {
      const channel = await inspect(target);
      queueMicrotask(() => {
        if (fault === 'auth') channel.method = 'api_key';
        else Object.assign(channel, { [fault]: undefined });
      });
      return channel;
    };
    assert.ok((await f.adapter.discover(f.route)).every(c => c.status !== 'supported'));
    await assert.rejects(f.start());
    assert.equal(f.requests.length, 0);
  }
});

test('a credit block may have one matching terminal error but never a success', async t => {
  for (const kind of ['error', 'success'] as const) {
    const f = fixture(t);
    const session_id = f.frames[0]!.session_id;
    f.frames.splice(2, 1, { type: 'rate_limit_event', errorCode: 'credits_required', session_id },
      { type: 'result', subtype: kind, is_error: kind === 'error', session_id });
    const complete = await (await f.start()).completion;
    if (kind === 'error') {
      assert.equal(complete?.outcome.kind, 'failed');
      assert.equal(complete.outcome.error.kind, 'billing_blocked');
    } else assert.equal(complete, null);
  }
});

test('an ambiguous interrupt cannot be duplicated while the same stream remains open', async t => {
  const f = fixture(t);
  const stop = deferred<void>();
  let calls = 0;
  f.overrides.query = async function* () { yield f.frames[0]!; await stop.promise; };
  f.overrides.interrupt = async () => { calls++; throw Error('private'); };
  const run = await f.start();
  await assert.rejects(f.adapter.cancel(f.owner), /claude_interrupt_unverified/);
  await assert.rejects(f.adapter.cancel(f.owner));
  stop.resolve();
  assert.equal(await run.completion, null);
  assert.equal(calls, 1);
});

test('a replaced account or resume session cannot receive interrupt or supply a candidate', async t => {
  for (const change of ['identity', 'session']) {
    const f = fixture(t, 1, true);
    const stop = deferred<void>();
    let calls = 0;
    let channel!: SyntheticConnection;
    f.overrides.query = async function* () { yield f.frames[0]!; await stop.promise; yield f.frames[2]!; };
    f.overrides.interrupt = async () => { calls++; };
    const inspect = f.host.inspect;
    f.host.inspect = async target => channel = await inspect(target);
    const run = await f.start();
    if (change === 'identity') channel.identity = { status: 'unknown' };
    else channel.savedSession = { ...f.source, nativeId: id(999) };
    const sent = await f.adapter.cancel(f.owner).then(() => true, () => false);
    stop.resolve();
    assert.equal(await run.completion, null);
    assert.equal(sent, false);
    assert.equal(calls, 0);
  }
});

test('Claude cannot launch a matching owner under another Gate run', async t => {
  const f = fixture(t);
  const stale = { ...f.execution.launchIntent!, gateRunId: 'foreign-run' };
  await assert.rejects(f.adapter.start(f.spec, stale, f.input));
  assert.deepEqual(f.targets, []);
  assert.deepEqual(f.requests, []);
});

test('Claude rejects conflicting profile and live proofs independently before query', async t => {
  for (const op of ['execute', 'native_resume', 'cancel'] as const) {
    const f = fixture(t, 1, op === 'native_resume');
    const negative = { ...f.config.proofs.find(c => c.operation === op)!, id: id<'capability'>(999), status: 'unsupported' as const };
    const proofs = [...f.config.proofs, negative];
    const adapter = new SyntheticClaudeAdapter(f.host, { ...f.config, proofs }, { execution: f.execution, checkpointId });
    assert.equal((await adapter.discover(f.route)).find(c => c.operation === op)?.status, 'unknown');
    await assert.rejects(adapter.start(f.spec, f.owner, f.input));
    f.update({ capabilities: proofs });
    await assert.rejects(f.start());
    assert.equal(f.requests.length, 0);
  }
});
