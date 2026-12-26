import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { syntheticAntigravity, type FixtureHost, type Protocol, type Terminal } from '../src/v2/antigravity/adapter.ts';
import type { DispatchFacts } from '../src/v2/authority.ts';
import { deferred } from '../src/v2/fakes.ts';
import { beginLaunch, markRunning, recordAgentEvent, reserveTask, settleExecution } from '../src/v2/lifecycle.ts';
import type { RunSpec } from '../src/v2/model.ts';
import type { StartInput } from '../src/v2/ports.ts';
import { attempt, checkpoint, capability, id, ownedFixture, queued, savedSession, spec } from './fixtures/owned.ts';

function fixture(t: TestContext, protocol: Protocol = 'headless.fixture.1', mode: 'fresh' | 'resume' | 'handoff' = 'fresh') {
  const f = ownedFixture(t);
  const { goodFacts: base, intent } = f;
  const previous = id<'attempt'>(700);
  const source = { ...savedSession, createdBy: previous };
  const prior = { ...checkpoint, attemptId: previous, id: id<'checkpoint'>(701), diff: spec.diff };
  const request: RunSpec = { ...spec, intent: mode === 'resume' ? { kind: 'native_resume', sessionId: source.id }
    : mode === 'handoff' ? { kind: 'handoff', checkpointId: prior.id } : { kind: 'fresh' } };
  const prompt = 'PRIVATE_INPUT';
  const input: StartInput = mode === 'resume' ? { kind: 'native_resume', nativeId: source.nativeId, prompt }
    : mode === 'handoff' ? { kind: 'handoff', checkpoint: prior, prompt } : { kind: 'fresh', prompt };
  const versions = { protocolVersion: protocol, adapterVersion: 'agy.synthetic.2', binaryIdentity: 'agy.fixture' };
  const facts: DispatchFacts = { ...base, agent: { ...base.agent, kind: 'antigravity', ...versions },
    capabilities: (['execute', 'cancel', 'native_resume'] as const).map((operation, i) => ({
      ...capability, ...versions, operation, id: id<'capability'>(800 + i),
    })),
    continuation: mode === 'resume' ? { kind: 'native_resume', session: source }
      : mode === 'handoff' ? { kind: 'handoff', checkpoint: prior, authorized: true } : { kind: 'fresh' } };
  const reserved = reserveTask({ ...queued, sessionId: mode === 'resume' ? source.id : null,
    checkpointId: mode === 'handoff' ? prior.id : null }, { ...attempt, spec: request }, f.execution.reservation, facts);
  const execution = beginLaunch(reserved, facts, intent);
  const owner = { attemptId: intent.attemptId, reservationId: intent.reservationId, workerId: intent.workerId,
    ownerEpoch: intent.ownerEpoch, fence: intent.fence };
  const state = { execution, facts, autoPurchase: false, opens: 0, cancels: 0, now: 101 };
  const session = { ...(mode === 'resume' ? source : savedSession), status: 'active' as const };
  const address = { protocol, attemptId: intent.attemptId };
  const pending = deferred<Terminal | null>();
  const host: FixtureHost = {
    mode: 'synthetic', permit: { owner }, stopped: () => false, now: () => state.now, current: () => state,
    session: () => state.opens ? session : mode === 'resume' ? source : null,
    checkpoint: () => checkpoint,
    open(target) {
      assert.deepEqual(target, address);
      state.opens++;
      return { result: pending.promise, async cancel() { state.cancels++; } };
    },
  };
  const adapter = syntheticAntigravity(protocol, execution, host);
  const start = () => adapter.start(request, owner, input);
  return { ...f, execution, state, host, owner, request, input, address, session, source, prior, adapter, start,
    resolve: pending.resolve, candidate: { ...address, session, kind: 'candidate', checkpointId: checkpoint.id } as const };
}

const copyright = { kind: 'diagnostic', text: '著作物に似る可能性があるため生成内容がフィルターされた' };
const retries = { kind: 'diagnostic', text: 'Output retries exhausted after 4 attempts' };
const safety = { kind: 'policy', reason: 'safety' };

test('only explicit failure can classify upstream rejection, exhaustion and conflicts', async t => {
  async function failure(diagnostics: unknown[], protocol: Protocol = 'headless.fixture.1') {
    const f = fixture(t, protocol);
    f.resolve({ ...f.address, kind: 'failed', diagnostics });
    const result = await (await f.start()).completion;
    assert.ok(result?.outcome.kind === 'failed');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|著作物|Output retries/);
    return result.outcome.error;
  }
  const blocked = await failure([copyright, retries]);
  assert.equal(blocked.kind, 'copyright_filter');
  assert.equal(blocked.evidence, 'versioned_diagnostic');
  assert.match(blocked.diagnosticRef, /upstream-attempts=4$/);
  assert.equal((await failure([copyright], 'acp.fixture.1')).kind, 'unknown_agent_error');
  assert.equal((await failure([{ kind: 'policy', reason: 'copyright' }], 'acp.fixture.1')).kind, 'copyright_filter');
  assert.equal((await failure([safety, retries])).kind, 'content_safety');
  for (const frames of [[], [retries], [safety, copyright], [{ kind: 'output', text: copyright.text }],
    [{ kind: 'diagnostic', text: 'PRIVATE ' + copyright.text }], [{ status: 429 }], [safety, null], Array(33).fill(safety)])
    assert.equal((await failure(frames)).kind, 'unknown_agent_error');
});

test('missing or unrelated terminal evidence retains the reservation even after independent exit', async t => {
  for (const fault of ['open', 'read', 'missing', 'attempt', 'version', 'kind', 'interrupted']) {
    const f = fixture(t);
    if (fault === 'open') f.host.open = () => { throw Error('PRIVATE'); };
    if (fault === 'read') f.host.open = () => ({ result: Promise.reject(Error('PRIVATE')), async cancel() {} });
    if (fault === 'missing') f.resolve(null);
    if (fault === 'attempt') f.resolve({ ...f.address, attemptId: id(951), kind: 'failed', diagnostics: [] });
    if (fault === 'version') f.resolve({ ...f.address, protocol: 'acp.fixture.1', kind: 'failed', diagnostics: [] });
    if (fault === 'kind') f.resolve({ ...f.address } as Terminal);
    if (fault === 'interrupted') f.resolve({ ...f.address, kind: 'interrupted' });
    const result = await (await f.start()).completion;
    assert.equal(result, null);
    const stopped = settleExecution(markRunning(f.execution, f.started), result, f.exited, 103);
    assert.equal(stopped.task.status, 'reconcile_required');
    assert.equal(stopped.reservation.status, 'reconciling');
    await assert.rejects(f.start());
  }
});

test('one host permits one open across adapter instances, with route, owner and authority pinned', async t => {
  const f = fixture(t);
  const other = syntheticAntigravity(f.address.protocol, f.execution, f.host);
  const alternate = { ...spec.route, model: 'changed' };
  assert.deepEqual(await f.adapter.discover(alternate), []);
  assert.equal((await f.adapter.discover(spec.route)).length, 3);
  assert.deepEqual(await f.adapter.observeIdentity(spec.route), { status: 'unknown' });
  assert.deepEqual(await f.adapter.observeQuota(spec.route), []);
  await assert.rejects(f.adapter.start({ ...spec, route: alternate }, f.owner, f.input));
  await assert.rejects(f.adapter.start(spec, { ...f.owner, fence: 'another' }, f.input));
  await assert.rejects(f.adapter.start(spec, f.owner, { ...f.input, prompt: 'x'.repeat(spec.maxInputBytes + 1) }));
  const run = await f.start();
  await assert.rejects(other.start(spec, f.owner, f.input));
  f.resolve(f.candidate);
  assert.deepEqual((await run.completion)?.outcome, { kind: 'candidate', checkpointId: checkpoint.id });
  await assert.rejects(f.start());
  assert.equal(f.state.opens, 1);
});

test('absent or stale proofs, pause, ownership drift and auto purchase prevent opening', async t => {
  for (const fault of ['cancel', 'execute', 'native_resume', 'stale', 'version', 'pause', 'owner', 'purchase']) {
    const f = fixture(t, 'acp.fixture.1', 'resume');
    const { facts } = f.state;
    f.state.facts = { ...facts, globallyPaused: fault === 'pause', ownerEpoch: fault === 'owner' ? 'old' : facts.ownerEpoch,
      capabilities: facts.capabilities.filter(c => c.operation !== fault).map(c => fault === 'version' ? { ...c, protocolVersion: 'old' } : c) };
    if (fault === 'stale') f.state.now = 150;
    if (fault === 'purchase') f.state.autoPurchase = true;
    await assert.rejects(f.start());
    assert.equal(f.state.opens, 0);
  }
});

test('resume requires the exact stored session and preserves its native identifier on failure', async t => {
  const f = fixture(t, 'acp.fixture.1', 'resume');
  const read = f.host.session;
  for (const patch of [{ id: id<'session'>(900) }, { createdBy: spec.attemptId }, { namespace: 'other' },
    { worktree: { ...spec.worktree, identity: 'other' } }, { route: { ...spec.route, model: 'other' } }]) {
    f.host.session = () => ({ ...f.source, ...patch });
    await assert.rejects(f.start());
  }
  f.host.session = read;
  await assert.rejects(f.adapter.start(f.request, f.owner, { kind: 'native_resume', nativeId: 'other', prompt: '' }));
  assert.equal(f.state.opens, 0);
  const run = await f.start();
  f.resolve({ ...f.address, session: f.session, kind: 'failed', diagnostics: [safety] });
  let current = markRunning(f.execution, f.started);
  for await (const event of run.events) {
    assert.ok(event.kind === 'session');
    assert.deepEqual(event.session, { ...f.source, status: 'active' });
    current = recordAgentEvent(current, event, 101);
  }
  const waiting = settleExecution(current, await run.completion, null, 102);
  assert.equal(waiting.reservation.status, 'reconciling');
  const stopped = settleExecution(waiting, null, f.exited, 103);
  assert.equal(stopped.task.status, 'blocked');
  assert.equal(stopped.task.sessionId, f.source.id);
  assert.deepEqual(stopped.attempt.spec.worktree, spec.worktree);
  assert.deepEqual(stopped.attempt.spec.diff, spec.diff);
  assert.equal(stopped.task.repairsUsed, 0);
  assert.equal(stopped.task.draftPrId, null);
});

test('failed handoff retains sealed checkpoint and worktree', async t => {
  const f = fixture(t, 'headless.fixture.1', 'handoff');
  await assert.rejects(f.adapter.start(f.request, f.owner, { kind: 'handoff', prompt: '',
    checkpoint: { ...f.prior, artifactDigest: 'changed' } }));
  f.resolve({ ...f.address, kind: 'failed', diagnostics: [copyright] });
  const result = settleExecution(markRunning(f.execution, f.started), await (await f.start()).completion, f.exited, 103);
  assert.equal(result.task.status, 'blocked');
  assert.equal(result.task.checkpointId, f.prior.id);
  assert.deepEqual(result.attempt.spec.worktree, f.prior.worktree);
});

test('no candidate from an unrelated session, unsealed checkpoint or contradictory result', async t => {
  for (const fault of ['unsealed', 'worktree', 'attempt', 'session', 'native', 'unsupported', 'conflict']) {
    const f = fixture(t, 'headless.fixture.1', 'resume');
    if (fault === 'unsealed') f.host.checkpoint = () => ({ ...checkpoint, status: 'invalid' });
    if (fault === 'worktree') f.host.checkpoint = () => ({ ...checkpoint, worktree: { ...spec.worktree, identity: 'other' } });
    if (fault === 'attempt') f.host.checkpoint = () => ({ ...checkpoint, attemptId: id(901) });
    if (fault === 'session') f.host.session = () => f.state.opens ? null : f.source;
    if (fault === 'native') f.session.nativeId = 'changed';
    if (fault === 'unsupported') f.host.checkpoint = () => null;
    f.resolve(fault === 'conflict' ? { ...f.candidate, diagnostics: [safety] } as Terminal : f.candidate);
    assert.equal(await (await f.start()).completion, null);
  }
});

test('only the matching owner can request one cancel, acknowledgment is not terminal evidence', async t => {
  for (const outcome of ['interrupted', 'lost', 'candidate']) {
    const f = fixture(t);
    const run = await f.start();
    await assert.rejects(f.adapter.cancel!({ ...f.owner, fence: 'wrong' }));
    const cancel = f.adapter.cancel!(f.owner);
    await assert.rejects(f.adapter.cancel!(f.owner));
    await cancel;
    assert.equal(f.state.cancels, 1);
    f.resolve(outcome === 'interrupted' ? { ...f.address, kind: 'interrupted' } : outcome === 'lost' ? null : f.candidate);
    assert.equal((await run.completion)?.outcome.kind, outcome === 'interrupted' ? 'interrupted' : undefined);
    await assert.rejects(f.adapter.cancel!(f.owner));
  }
});

test('wrapping the same one-use permit does not allow a second open after lost evidence', async t => {
  const f = fixture(t);
  const alias = syntheticAntigravity(f.address.protocol, f.execution, { ...f.host, session: () => null });
  const run = await f.start();
  f.resolve(null);
  assert.equal(await run.completion, null);
  await assert.rejects(alias.start(f.request, f.owner, f.input));
  assert.equal(f.state.opens, 1);
  await f.adapter.cancel!(f.owner);
  await assert.rejects(f.adapter.cancel!(f.owner));
  assert.equal(f.state.cancels, 1);
});

test('independent stop confirmation prevents a late interrupt after a foreign result', async t => {
  const f = fixture(t);
  const run = await f.start();
  f.resolve({ ...f.candidate, attemptId: id(987) });
  assert.equal(await run.completion, null);
  f.host.stopped = () => true;
  await assert.rejects(f.adapter.cancel!(f.owner));
  assert.equal(f.state.cancels, 0);
});

test('a stopped owner cannot reopen a channel from a stale launching snapshot', async t => {
  const f = fixture(t);
  f.host.stopped = () => true;
  await assert.rejects(f.start(), /agy_unverified/);
  assert.equal(f.state.opens, 0);
});

test('Antigravity does not hide contradictory capability evidence by projecting only positive rows', async t => {
  const f = fixture(t);
  const { facts } = f.state;
  const negative = { ...facts.capabilities[0]!, id: id<'capability'>(999), status: 'unsupported' as const };
  f.state.facts = { ...facts, capabilities: [negative, ...facts.capabilities] };
  await assert.rejects(f.start());
  assert.equal(f.state.opens, 0);
  assert.ok(!(await f.adapter.discover(spec.route)).some(c => c.operation === 'execute' && c.status === 'supported'));
});
