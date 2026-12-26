import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenCodeAdapter, type Observation, type Result, type SyntheticPort } from '../src/v2/opencode/adapter.ts';
import { beginLaunch, reserveTask, markRunning, recordAgentEvent, settleExecution } from '../src/v2/lifecycle.ts';
import { parseId } from '../src/v2/model.ts';
import type { DispatchFacts } from '../src/v2/authority.ts';
import type { Attempt, Capability, QuotaObservation, Reservation, RunRoute, RunSpec, Session, Task } from '../src/v2/model.ts';
import type { StartInput } from '../src/v2/ports.ts';

function id<Entity extends string>(value: number) {
  return parseId<Entity>(`00000000-0000-4000-8000-${String(value).padStart(12, '0')}`);
}

const projectId = id<'project'>(1);
const issueId = id<'issue'>(2);
const taskId = id<'task'>(3);
const agentId = id<'agent'>(4);
const providerId = id<'provider'>(5);
const accountId = id<'account'>(6);
const profileId = id<'authProfile'>(7);
const poolId = id<'quotaPool'>(8);
const workerId = id<'worker'>(9);
const machineId = id<'machine'>(23);
const attemptId = id<'attempt'>(10);
const reservationId = id<'reservation'>(11);
const sessionId = id<'session'>(12);
const scope = { projectId, issueId, taskId, policyRevision: 2 };
const worktree = { identity: 'synthetic-worktree', gitCommonDirIdentity: 'git-identity' };
const diff = { base: 'base', head: 'head', digest: 'sha256:draft' };
const profile = { accountId, profileId, generation: 1, namespace: 'isolated' } as const;
const route = { agentId, providerId, model: 'pinned-model', effort: 'high',
  backend: { kind: 'remote', profile, quotaPoolIds: [poolId], spend: 'included_only' } } as const satisfies RunRoute;
const queued: Task = { id: taskId, projectId, issueId, policyRevision: 2, revision: 0,
  generation: 1, status: 'queued', attemptId: null, attemptCount: 0, checkpointId: null,
  sessionId: null, draftPrId: null, publication: null, lastOutcome: null, repairBudget: 1, repairsUsed: 0 };
const spec: RunSpec = { version: 1, scope, attemptId, reservationId, fence: 'fence', route, capabilityRevision: 2,
  worktree, diff, sessionNamespace: 'isolated', intent: { kind: 'fresh' }, stage: 'implement', expiresAt: 200, maxInputBytes: 200 };
const attempt: Attempt = { id: attemptId, number: 1, revision: 0, spec, status: 'reserved', sessionId: null,
  lastSequence: 0, effectiveRoute: null, completion: null };
const reservation: Reservation = { id: reservationId, taskId, attemptId, workerId, route, worktree,
  ownerEpoch: 'boot', fence: 'fence', status: 'reserved', expiresAt: 200, revision: 0 };
const owner = { reservationId, attemptId, workerId, ownerEpoch: 'boot', fence: 'fence' };

const capability: Capability = {
  id: id<'capability'>(14), revision: 2, evidenceRef: 'check', route, status: 'supported', evidence: 'runtime',
  operation: 'execute', adapterVersion: 'opencode-synthetic', protocolVersion: 'acp-1', binaryIdentity: 'binary', observedAt: 80, validUntil: 150,
};
const quota: QuotaObservation = { poolId, topologyRevision: 1, sequence: 1, observedAt: 90, validUntil: 150, status: 'available' };
const facts = { now: 100, globallyPaused: false, projectPaused: false, projectEnabled: true, ownerEpoch: 'boot', workerId, machineId,
  approvedRoute: route, observedDiff: diff, observedWorktree: worktree, requiredApprovals: [], approvals: [],
  agent: { id: agentId, revision: 1, kind: 'opencode', availability: 'available',
    adapterVersion: 'opencode-synthetic', protocolVersion: 'acp-1', binaryIdentity: 'binary' },
  provider: { id: providerId, kind: 'remote', enabled: true, revision: 1 },
  capabilities: [capability], continuation: { kind: 'fresh' }, backend: { kind: 'remote',
    account: { id: accountId, providerId, revision: 1, subject: 'synthetic-subject', billingScope: 'plan', ownership: 'verified' },
    profile: { id: profileId, agentId, accountId, revision: 1, generation: 1, namespace: 'isolated',
      credentialRef: 'opaque-ref', status: 'authorized' },
    identity: { status: 'verified', providerId, subject: 'synthetic-subject', billingScope: 'plan' },
    spendAuthorized: true, extraSpendAuthorized: false, observations: [quota],
    pools: [{ id: poolId, providerId, revision: 1, owner: 'org', externalPoolId: 'weekly', scope: 'all-models',
      accountIds: [accountId, id<'account'>(99)], window: 'week', status: 'verified' }],
  },
} as const satisfies DispatchFacts;

const native = '01900000-0000-7000-8000-000000000001';
const saved: Session = { id: sessionId, taskId, route, worktree, createdBy: id(23), revision: 2, nativeId: native,
  namespace: 'isolated', status: 'resumable' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

let serial = 0;
function fixture(resume = false) {
  const tag = String(++serial);
  const proofs = (['execute', 'native_resume', 'cancel', 'steer'] as const)
    .map((operation, n) => ({ ...capability, operation, id: id<'capability'>(30 + n) }));
  const options = { server: 'server-' + tag, database: 'db-' + tag, version: 'synthetic',
    binaryIdentity: 'binary', protocolVersion: 'acp-1', adapterVersion: 'opencode-synthetic',
    route, proofs, identity: facts.backend.identity };
  const observation: Observation = { server: options.server, database: options.database, version: options.version,
    binaryIdentity: 'binary', protocolVersion: 'acp-1', active: options.identity, effectiveRoute: route,
    billing: 'included_only', autoPurchase: false, managed: true, idle: true, credentialSource: 'managed', loadSession: true, cancel: true };
  const current: RunSpec = resume ? { ...spec, intent: { kind: 'native_resume', sessionId } } : spec;
  const task = resume ? { ...queued, sessionId } : queued;
  const live: DispatchFacts = { ...facts, capabilities: proofs,
    continuation: resume ? { kind: 'native_resume', session: saved } : { kind: 'fresh' } };
  const intent = { ...owner, repositoryId: '1', engine: 'v2' as const, gateRunId: 'gate', taskId, worktree };
  const execution = beginLaunch(reserveTask(task, { ...attempt, spec: current }, reservation, facts), live, intent);
  const input: StartInput = resume ? { kind: 'native_resume', prompt: 'continue', nativeId: native }
    : { kind: 'fresh', prompt: 'test' };
  const result = deferred<Result | null>();
  const idle = deferred<boolean>();
  const calls: string[] = [];
  const port: SyntheticPort = {
    mode: 'synthetic', now: () => 100, inspect: async () => observation, assertCurrent: () => ({ current: true, facts: live, execution }),
    async prepare(_, spec, source) {
      return { origin: source ? 'loaded' : 'created', previouslyKnown: !!source, scope: spec.scope,
        session: source ?? { ...saved, status: 'active', id: id(300), revision: 0, createdBy: attemptId } };
    },
    async switchIdle() { calls.push('switch'); observation.active = options.identity; },
    async prompt(expected, spec, actualOwner, prepared, value) {
      assert.deepEqual(expected, observation);
      assert.deepEqual(actualOwner, owner);
      assert.equal(prepared.session.nativeId, native);
      calls.push(value.kind);
      return { progress: [], nativeId: native, result: result.promise, quiescent: idle.promise, async cancel() { calls.push('cancel'); } };
    },
  };
  const adapter = new OpenCodeAdapter(options, port, execution);
  const admin = new OpenCodeAdapter(options, port);
  return { options, port, intent, execution, admin, adapter, current, input, result, idle, calls, observation,
    start: () => adapter.start(current, owner, input) };
}

test('idle switch is exclusive across instances, then re-observes identity', async () => {
  const f = fixture();
  f.observation.active = { ...facts.backend.identity, subject: 'other' };
  const switching = f.admin.selectIdle();
  await assert.rejects(f.start(), /busy/);
  await switching;
  assert.deepEqual(f.calls, ['switch']);
  assert.deepEqual(await f.admin.observeIdentity(route), facts.backend.identity);
  f.observation.active = { ...facts.backend.identity, subject: 'other' };
  f.port.switchIdle = async () => {};
  await assert.rejects(f.admin.selectIdle(), /unconfirmed/);
  await assert.rejects(f.start(), /busy/);
  assert.deepEqual(f.calls, ['switch']);
});

test('reject environment precedence, idle uncertainty, model, pool and server drift', async () => {
  for (const change of [{ autoPurchase: true }, { billing: 'unknown' }, { billing: 'metered' },
    { credentialSource: 'environment' }, { idle: false }, { server: 'different' },
    { effectiveRoute: { ...route, model: 'other' } },
    { effectiveRoute: { ...route, backend: { ...route.backend, quotaPoolIds: [] } } }]) {
    const f = fixture();
    Object.assign(f.observation, change);
    await assert.rejects(f.start());
    assert.deepEqual(f.calls, []);
  }
});

test('loadSession requires both handshake and runtime proof, saved native ID must match', async () => {
  const f = fixture(true);
  f.observation.loadSession = false;
  assert.equal((await f.adapter.discover(route)).find(c => c.operation === 'native_resume')?.status, 'unsupported');
  await assert.rejects(f.start());
  const g = fixture(true);
  await assert.rejects(g.adapter.start(g.current, owner, { ...g.input, kind: 'native_resume', nativeId: 'other' }));
  g.port.now = () => 150;
  await assert.rejects(g.start());
  assert.deepEqual(g.calls, []);
});

test('resume and owner-bound cancel keep scope until independent quiescence', async () => {
  const f = fixture(true);
  const run = await f.start();
  const events = [];
  for await (const event of run.events) events.push(event);
  assert.equal(events[0]?.kind === 'session' && events[0].session.id, sessionId);
  await assert.rejects(f.adapter.cancel({ ...owner, ownerEpoch: 'other' }));
  await f.adapter.cancel(owner);
  await assert.rejects(f.adapter.cancel(owner));
  assert.deepEqual(f.calls, ['native_resume', 'cancel']);
  f.result.resolve({ kind: 'cancelled' });
  assert.equal((await run.completion)?.outcome.kind, 'interrupted');
  await assert.rejects(f.admin.selectIdle(), /busy/);
  await assert.rejects(new OpenCodeAdapter({ ...f.options, server: 'alias' }, f.port).selectIdle(), /busy/);
  f.idle.resolve(true);
  await f.idle.promise;
  await f.admin.selectIdle();
  await assert.rejects(f.start());
});

test('structured provider errors are scoped; EOF never supplies success', async () => {
  for (const [code, expected] of Object.entries({ auth: 'auth_error', billing: 'billing_blocked',
    network: 'network_error', context: 'context_limited', quota: 'quota_limited', other: 'unknown_agent_error' })) {
    const f = fixture();
    const run = await f.start();
    f.result.resolve({ kind: 'provider', code: code as Extract<Result, { kind: 'provider' }>['code'], poolId, resetsAt: null });
    const outcome = (await run.completion)?.outcome;
    assert.equal(outcome?.kind === 'failed' && outcome.error.kind, expected);
    f.idle.resolve(true);
  }
  const f = fixture();
  const run = await f.start();
  f.result.resolve({ kind: 'provider', code: 'quota', poolId: id(100), resetsAt: null });
  const outcome = (await run.completion)?.outcome;
  assert.equal(outcome?.kind === 'failed' && outcome.error.kind, 'unknown_agent_error');
  const g = fixture();
  const next = await g.start();
  g.result.resolve(null);
  assert.equal(await next.completion, null);
});

test('uncertain switch or prompt never unlocks state, and cause is redacted', async () => {
  const f = fixture();
  f.observation.active = { ...facts.backend.identity, subject: 'other' };
  f.port.switchIdle = async () => { throw new Error('private'); };
  await assert.rejects(f.admin.selectIdle(), { message: 'opencode_selection_unconfirmed' });
  await assert.rejects(f.start(), /busy/);
  const g = fixture();
  g.port.prompt = async () => { throw new Error('private'); };
  await assert.rejects(g.start(), { message: 'opencode_start_unconfirmed' });
  await assert.rejects(g.admin.selectIdle(), /busy/);
});

test('reject stale owner and capability-free cancellation', async () => {
  const f = fixture();
  f.observation.cancel = false;
  const run = await f.start();
  await assert.rejects(f.adapter.cancel(owner), /unavailable/);
  f.result.resolve({ kind: 'end_turn' });
  assert.equal((await run.completion)?.outcome.kind, 'unknown');
  const g = fixture();
  await assert.rejects(g.adapter.start(g.current, { ...owner, workerId: id(99) }, g.input));
  assert.deepEqual(g.calls, []);
});

test('binding cannot omit or mutate the gate intent', async () => {
  const f = fixture();
  for (const launchIntent of [undefined, { ...f.intent, ownerEpoch: 'other' }, { ...f.intent, taskId: id<'task'>(99) }]) {
    const adapter = new OpenCodeAdapter(f.options, f.port, { ...f.execution, launchIntent });
    await assert.rejects(adapter.start(f.current, owner, f.input), /binding/);
  }
  assert.deepEqual(f.calls, []);
});

test('prepared session, scope, worktree and freshness are checked before exposing the prompt', async () => {
  for (const fault of ['nativeId', 'scope', 'worktree', 'existing', 'paused', 'expiry', 'async', 'drift']) {
    const f = fixture(fault !== 'existing');
    const prepare = f.port.prepare;
    f.port.prepare = async (...args) => {
      const value = await prepare(...args);
      const evidence = f.port.assertCurrent(owner);
      if (fault === 'nativeId') value.session = { ...value.session, nativeId: 'other' };
      if (fault === 'scope') value.scope = { ...value.scope, policyRevision: 99 };
      if (fault === 'worktree') value.session = { ...value.session, worktree: { ...worktree, identity: 'other' } };
      if (fault === 'existing') value.previouslyKnown = true;
      if (fault === 'paused') f.port.assertCurrent = () => ({ ...evidence, facts: { ...evidence.facts, globallyPaused: true } });
      if (fault === 'expiry') {
        f.port.now = () => 150;
        f.port.assertCurrent = () => ({ ...evidence, facts: { ...evidence.facts, now: 150 } });
      }
      if (fault === 'async') Object.assign(f.port, { assertCurrent: async () => evidence });
      if (fault === 'drift') f.observation.credentialSource = 'environment';
      return value;
    };
    await assert.rejects(f.start(), /unconfirmed/);
    assert.deepEqual(f.calls, [], fault);
  }
});

test('loss of terminal evidence preserves independent cancellation until confirmed idle', async () => {
  for (const reject of [false, true]) {
    const f = fixture();
    const prompt = f.port.prompt;
    f.port.prompt = async (...args) => {
      const turn = await prompt(...args);
      if (reject) turn.result = Promise.reject(new Error('private'));
      return turn;
    };
    const run = await f.start();
    f.result.resolve(null);
    assert.equal(await run.completion, null);
    await f.adapter.cancel(owner);
    assert.deepEqual(f.calls, ['fresh', 'cancel']);
    await assert.rejects(f.admin.selectIdle(), /busy/);
    f.idle.resolve(true);
    await f.idle.promise;
    await f.admin.selectIdle();
  }
});

test('ordered progress and sealed checkpoint require independent exit before verification', async () => {
  const f = fixture();
  const prompt = f.port.prompt;
  f.port.prompt = async (...args) => ({ ...await prompt(...args), progress: ['planning', 'checking'] });
  const run = await f.start();
  const checkpoint = { id: id<'checkpoint'>(400), attemptId, revision: 1, scope, worktree,
    diff: { ...diff, head: 'candidate', digest: 'sha256:candidate' }, artifactDigest: 'fixture',
    remainingWork: [], status: 'sealed' as const };
  f.result.resolve({ kind: 'end_turn', checkpoint });
  const completion = await run.completion;
  assert.equal(completion?.sequence, 4);
  assert.equal(completion?.outcome.kind, 'candidate');
  let state = markRunning(f.execution, { ...owner, kind: 'started', effectiveRoute: route, launchIntent: f.intent });
  for await (const event of run.events) state = recordAgentEvent(state, event, 101);
  const waiting = settleExecution(state, completion, null, 102, checkpoint);
  assert.equal(waiting.reservation.status, 'reconciling');
  const done = settleExecution(waiting, null, { ...owner, kind: 'exit_confirmed', launchIntent: f.intent }, 103, checkpoint);
  assert.equal(done.task.status, 'verifying');
  assert.equal(done.task.checkpointId, checkpoint.id);
});

test('do not dispatch or select an account on synthetic host or billing drift', async () => {
  const f = fixture();
  const prepare = f.port.prepare;
  f.port.prepare = async (...args) => {
    const prepared = await prepare(...args);
    f.observation.autoPurchase = true;
    return prepared;
  };
  await assert.rejects(f.start());
  await assert.rejects(f.admin.selectIdle());
  assert.deepEqual(f.calls, []);
  const g = fixture();
  const evidence = g.port.assertCurrent(owner);
  assert.equal(evidence.facts.backend.kind, 'remote');
  const backend = { ...evidence.facts.backend, extraSpendAuthorized: true };
  g.port.assertCurrent = () => ({ ...evidence, facts: { ...evidence.facts, backend } });
  await assert.rejects(g.start());
  assert.deepEqual(g.calls, []);
});

test('an unrecognized terminal observation carries no completion evidence', async () => {
  const f = fixture();
  const run = await f.start();
  f.result.resolve({ kind: 'invalid' } as unknown as Result);
  assert.equal(await run.completion, null);
  f.idle.resolve(true);
});

test('malformed progress keeps the confirmed session cancellable without terminal authority', async () => {
  for (const fault of ['overflow', 'invalid', 'uncloneable', 'getter']) {
    const f = fixture(true);
    const prompt = f.port.prompt;
    f.port.prompt = async (...args) => {
      const turn = await prompt(...args);
      if (fault === 'overflow') turn.progress = Array(65).fill('planning');
      if (fault === 'invalid') Object.assign(turn, { progress: ['planning', 'private'] });
      if (fault === 'uncloneable') Object.assign(turn, { progress: [() => {}] });
      if (fault === 'getter') Object.defineProperty(turn, 'progress', { get() { throw Error('private'); } });
      if (fault !== 'overflow') turn.result = Promise.reject(Error('private'));
      return turn;
    };
    const run = await f.start();
    f.result.resolve({ kind: 'cancelled' });
    const events = [];
    for await (const event of run.events) events.push(event);
    assert.deepEqual(events.map(e => e.kind), ['session']);
    const completion = await run.completion;
    assert.equal(completion, null);
    let state = markRunning(f.execution, { ...owner, kind: 'started', effectiveRoute: route, launchIntent: f.intent });
    for (const event of events) state = recordAgentEvent(state, event, 101);
    const waiting = settleExecution(state, completion, null, 102);
    assert.equal(waiting.task.sessionId, sessionId);
    assert.equal(waiting.reservation.status, 'reconciling');
    const exited = settleExecution(waiting, null, { ...owner, kind: 'exit_confirmed', launchIntent: f.intent }, 103);
    assert.equal(exited.reservation.status, 'reconciling');
    await assert.rejects(f.adapter.cancel({ ...owner, fence: 'wrong' }), /unavailable/);
    const cancel = f.adapter.cancel(owner);
    await assert.rejects(f.adapter.cancel(owner), /unavailable/);
    await cancel;
    assert.deepEqual(f.calls, ['native_resume', 'cancel']);
    await assert.rejects(f.admin.selectIdle(), /busy/);
    await assert.rejects(f.start());
    f.idle.resolve(true);
    await f.idle.promise;
    await f.admin.selectIdle();
  }
});

test('a foreign or changed turn never receives cancellation', async () => {
  for (const switchEarly of [true, false]) {
    const f = fixture();
    let current = native;
    const prompt = f.port.prompt;
    f.port.prompt = async (...args) => {
      const turn = await prompt(...args);
      if (switchEarly) current = 'foreign';
      return { ...turn, get nativeId() { return current; }, result: Promise.reject(Error('private')) };
    };
    if (switchEarly) await assert.rejects(f.start(), /unconfirmed/);
    else {
      const run = await f.start();
      current = 'foreign';
      assert.equal(await run.completion, null);
    }
    await assert.rejects(f.adapter.cancel(owner), /unavailable/);
    assert.deepEqual(f.calls, ['fresh']);
    await assert.rejects(f.admin.selectIdle(), /busy/);
    f.idle.resolve(true);
    await f.idle.promise;
    await f.admin.selectIdle();
  }
});

test('a profile proof cannot silently replace a withdrawn live cancel capability', async () => {
  const f = fixture();
  const current = f.port.assertCurrent;
  f.port.assertCurrent = owner => {
    const e = current(owner);
    return { ...e, facts: { ...e.facts, capabilities: e.facts.capabilities.filter(c => c.operation !== 'cancel') } };
  };
  const run = await f.start();
  f.result.resolve(null);
  assert.equal(await run.completion, null);
  await assert.rejects(f.adapter.cancel(owner), /unavailable/);
  assert.deepEqual(f.calls, ['fresh']);
  f.idle.resolve(true);
});

test('only explicit false reports unsupported resume or cancellation at discovery', async () => {
  for (const value of [undefined, null, 0, 'false', false]) {
    const f = fixture(true);
    Object.assign(f.observation, { loadSession: value, cancel: value });
    const rows = await f.adapter.discover(route);
    for (const op of ['native_resume', 'cancel']) {
      const row = rows.find(c => c.operation === op);
      assert.equal(row?.status, value === false ? 'unsupported' : 'unknown');
    }
    assert.equal(rows.find(c => c.operation === 'steer')?.status, 'unsupported');
    await assert.rejects(f.start());
    assert.deepEqual(f.calls, []);
  }
});

test('a returned negative capability cannot rewrite the profile used by later discovery', async () => {
  const f = fixture();
  const result = await f.adapter.discover(route);
  const steer = result.find(c => c.operation === 'steer')!;
  Object.assign(steer.route, { model: 'other' });
  assert.deepEqual(await f.adapter.observeIdentity(route), f.options.identity);
  assert.equal((await f.adapter.discover(route)).find(c => c.operation === 'execute')?.status, 'supported');
  assert.deepEqual(f.calls, []);
});

test('OpenCode cannot prompt a matching owner under another Gate run', async () => {
  const f = fixture();
  const stale = { ...f.intent, gateRunId: 'foreign-run' };
  f.port.prompt = async () => { f.calls.push('prompt'); throw Error('unexpected_prompt'); };
  await assert.rejects(f.adapter.start(f.current, stale, f.input));
  assert.deepEqual(f.calls, []);
});

test('OpenCode refuses contradictory live execution proofs even with an unambiguous profile', async () => {
  const f = fixture();
  const current = f.port.assertCurrent;
  f.port.assertCurrent = owner => {
    const state = current(owner);
    const negative = { ...state.facts.capabilities[0]!, id: id<'capability'>(999), status: 'unsupported' as const };
    return { ...state, facts: { ...state.facts, capabilities: [...state.facts.capabilities, negative] } };
  };
  await assert.rejects(f.start());
  assert.deepEqual(f.calls, []);
});

test('OpenCode profile checks the active revision before filtering supported proofs', async () => {
  for (const resume of [false, true]) {
    const operation = resume ? 'native_resume' : 'execute';
    const f = fixture(resume);
    const row = f.options.proofs.find(p => p.operation === operation)!;
    for (const proofs of [
      [...f.options.proofs, { ...row, id: id<'capability'>(808), evidenceRef: '', status: 'unsupported' as const }],
      f.options.proofs.map(p => p !== row ? p : { ...p, observedAt: -1 }),
      f.options.proofs.map(p => p !== row ? p : { ...p, validUntil: Infinity }),
    ]) {
      const adapter = new OpenCodeAdapter({ ...f.options, proofs }, f.port, f.execution);
      await assert.rejects(adapter.start(f.current, owner, f.input));
      assert.deepEqual(f.calls, []);
    }
  }
});

test('OpenCode unrelated negative profile proofs do not disable resume or owner cancellation', async () => {
  const f = fixture(true);
  const row = { ...f.options.proofs.find(p => p.operation === 'native_resume')!, status: 'unsupported' as const };
  const other = { ...route, backend: { ...route.backend, profile: { ...profile, generation: 2 } } };
  const proofs = [...f.options.proofs, { ...row, validUntil: 100 }, { ...row, observedAt: 101 },
    { ...row, revision: 1 }, { ...row, route: other }];
  const adapter = new OpenCodeAdapter({ ...f.options, proofs }, f.port, f.execution);
  const run = await adapter.start(f.current, owner, f.input);
  await adapter.cancel(owner);
  f.result.resolve({ kind: 'cancelled' });
  f.idle.resolve(true);
  assert.deepEqual(f.calls, ['native_resume', 'cancel']);
  assert.equal((await run.completion)?.outcome.kind, 'interrupted');
});
