import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import test, { type TestContext } from 'node:test';
import { deferred } from '../src/v2/fakes.ts';
import { decodePilot, pilotPath, type PilotController, type PilotRequest, type PilotView } from '../src/v2/self-host/gui-contract.ts';
import { openPilotServer } from '../src/v2/self-host/gui-server.ts';
import { glossaryPath, glossaryRepository } from '../src/v2/self-host/scope.ts';
import { createPilotFeed } from '../web/v2/pilot/feed.ts';

function ready(): PilotView {
  return { schemaVersion: 1, source: 'self_host', generation: randomUUID(), revision: 4, observedAt: 1000,
    repository: glossaryRepository, issueNumber: 100, file: glossaryPath, phase: 'ready', requestAvailable: true,
    model: 'fixture-model', effort: 'high', task: null, reason: null };
}
function submitted(frame: PilotView): PilotView {
  return { ...frame, revision: frame.revision + 1, phase: 'submitted', requestAvailable: false, reason: 'already_requested' };
}

// Fake controller; real per-session HTTP transport. No account or provider is contacted.
async function rig(t: TestContext, initial = ready()) {
  const testState: {frame: PilotView; requests: PilotRequest[]; perform: PilotController['request']} = {
    frame: initial, requests: [],
    async perform(_input, authorized) {
      assert.ok(authorized());
      return testState.frame = submitted(testState.frame);
    },
  };
  const controller: PilotController = {
    view() { return testState.frame; },
    request(input, authorized) {
      testState.requests.push(input);
      return testState.perform(input, authorized);
    },
  };
  const server = await openPilotServer(controller);
  t.after(() => server.close());
  const { origin } = server;
  const key = new URL(server.url).hash.slice(1);
  const auth = { origin, 'x-pilot-csrf': key, 'sec-fetch-site': 'same-origin' };
  const login = (extra: Record<string, string> = {}) => fetch(origin + '/api/v2/bootstrap',
    { method: 'POST', headers: { ...auth, ...extra } });
  const session = await login();
  assert.equal(session.status, 204);
  const cookie = session.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  const headers = { cookie: cookie.split(';')[0]!, 'sec-fetch-site': 'same-origin' };
  const get = (path = pilotPath) => fetch(origin + path, { headers });
  const response = await get();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), initial);
  const proof = response.headers.get('x-pilot-csrf') ?? '';
  const postHeaders = { ...headers, origin, 'content-type': 'application/json', 'x-pilot-csrf': proof };
  const payload = { requestId: randomUUID(), generation: initial.generation, revision: initial.revision };
  const post = (data: unknown = payload, extra: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(origin + pilotPath, { method: 'POST', headers: { ...postHeaders, ...extra }, signal,
      body: typeof data === 'string' ? data : JSON.stringify(data) });
  return { ...server, testState, key, login, get, proof, payload, postHeaders, post };
}

test('pilot is separate from the preview origin, not public, with an exact session grant and no generic action', async t => {
  const f = await rig(t);
  const other = await rig(t);
  assert.equal((await f.login()).status, 403);
  assert.notEqual(f.proof, f.key);
  assert.notEqual(f.proof, other.proof);
  assert.match(f.proof, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await fetch(f.origin + pilotPath)).status, 401);
  for (const path of ['/api/v2/status', '/api/v2/actions', '/api/v2/snapshot', '/api/v2/events', '/api/v2/publish']) {
    assert.equal((await f.get(path)).status, 404);
    assert.equal((await fetch(f.origin + path, { method: 'POST' })).status, 405);
  }
  assert.equal((await f.get(pilotPath + '?action=run')).status, 400);
  const hostStatus = await new Promise(resolve => {
    const req = request(f.origin + pilotPath, { headers: { ...f.postHeaders, host: '127.0.0.1:1' } }, r => {
      r.resume(); resolve(r.statusCode);
    });
    req.on('error', () => resolve(0));
    req.end();
  });
  assert.equal(hostStatus, 403);
  for (const extra of [{ origin: 'null' }, { origin: '' }, { 'sec-fetch-site': 'same-site' },
    { 'x-pilot-csrf': other.proof }, { 'x-pilot-csrf': f.key }, { 'x-pilot-csrf': '', 'x-preview-csrf': f.proof },
    { 'x-forwarded-host': 'not-local.invalid' }, { authorization: 'not-used' }] as Record<string, string>[]) {
    assert.equal((await f.post(f.payload, extra)).status, 403);
  }
  assert.equal((await f.post(f.payload, { cookie: other.postHeaders.cookie })).status, 401);
  assert.equal(f.testState.requests.length, 0);
  f.revoke();
  assert.equal((await f.get()).status, 401);
});

test('pilot accepts only three identifiers, no launch settings, stale or unoffered cursors', async t => {
  const f = await rig(t);
  assert.equal((await f.post(f.payload, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await f.post('x'.repeat(257))).status, 413);
  const text = JSON.stringify(f.payload);
  for (const raw of ['[]', 'null', {}, { ...f.payload, revision: '4' }, { ...f.payload, requestId: 'abc' },
    { ...f.payload, file: glossaryPath }, { ...f.payload, model: 'model' }, { ...f.payload, approval: true },
    '{"revision":4,' + text.slice(1), text.replace('generation', '\\u0067eneration')]) {
    assert.equal((await f.post(raw)).status, 400);
  }
  assert.equal((await f.post({ ...f.payload, generation: randomUUID() })).status, 409);
  f.testState.frame = { ...f.testState.frame, revision: 5 };
  assert.equal((await f.post()).status, 409);
  assert.equal((await f.post({ ...f.payload, revision: 5 })).status, 409);
  await f.get();
  f.testState.frame = { ...f.testState.frame, phase: 'locked', requestAvailable: false, reason: 'plan_expired' };
  assert.equal((await f.post({ ...f.payload, revision: 5 })).status, 403);
  assert.equal((await f.get()).headers.has('x-pilot-csrf'), false);
  assert.equal(f.testState.requests.length, 0);
});

test('submitted means committed, not started; only one invocation per listener including ambiguous loss', async t => {
  const f = await rig(t);
  const accepted = await f.post();
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), f.testState.frame);
  assert.equal(f.testState.frame.phase, 'submitted');
  assert.equal(f.testState.frame.task, null);
  assert.equal((await f.post()).status, 409);
  assert.equal((await f.get()).headers.has('x-pilot-csrf'), false);
  assert.deepEqual(f.testState.requests, [f.payload]);
  for (const persist of [false, true]) {
    const retry = await rig(t);
    const state = retry.testState;
    state.perform = async () => {
      const next = submitted(state.frame);
      if (!persist) return next; // write never took effect
      state.frame = next;
      throw new Error('not-for-display'); // acknowledgement lost
    };
    const uncertain = await retry.post();
    assert.equal(uncertain.status, 503);
    assert.equal(await uncertain.text(), '');
    const view = await retry.get();
    assert.equal(view.headers.has('x-pilot-csrf'), false);
    assert.deepEqual(await view.json(), state.frame);
    assert.equal((await retry.post({ ...retry.payload, requestId: randomUUID() })).status, 409);
    assert.equal(state.requests.length, 1);
  }
});

test('disconnect cannot free the request lane; revocation still fences the controller before durable admission', { timeout: 10000 }, async t => {
  const f = await rig(t);
  const started = deferred<() => boolean>();
  const pending = deferred<void>();
  f.testState.perform = async (_, authorized) => {
    started.resolve(authorized);
    await pending.promise;
    if (!authorized()) throw Error('revoked');
    return submitted(f.testState.frame);
  };
  const client = new AbortController();
  const delivery = f.post(f.payload, {}, client.signal);
  const authorized = await started.promise;
  try {
    client.abort();
    await assert.rejects(delivery);
    assert.equal((await f.post()).status, 429);
    f.revoke();
    assert.equal(authorized(), false);
    assert.equal(f.testState.requests.length, 1);
  } finally { pending.resolve(); }
});

test('self-host projection rejects extra fields, arbitrary text, incorrect scope and divergent snapshots', async t => {
  const frame = ready();
  const task = { status: 'running' as const, attempt: randomUUID(), session: randomUUID(), checkpoint: null };
  const running = { ...submitted(frame), phase: 'running' as const, task };
  assert.deepEqual(decodePilot(running, frame), running);
  for (const bad of [
    { ...running, phase: 'ready' }, { ...running, task: { ...task, session: 'provider handle' } },
    { ...running, task: { ...task, raw: 'not-for-display' } }, { ...running, reason: 'private diagnostic' },
    { ...running, model: 'secret-key' }, { ...running, source: 'synthetic' },
    { ...running, file: 'other.md' }, { ...running, repository: 'other/repo' },
    { ...running, generation: randomUUID() }, { ...running, issueNumber: 101 }, { ...running, effort: 'medium' },
    { ...running, observedAt: Date.now() + 60000 }, { ...running, observedAt: 999 }, { ...running, revision: 3 },
    { ...running, task: { ...task, checkpoint: randomUUID() } }, frame,
  ]) assert.throws(() => decodePilot(bad, running));
  const f = await rig(t);
  f.testState.frame = Object.assign({}, f.testState.frame, { diagnostic: 'not-for-display' });
  const rejected = await f.get();
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.has('x-pilot-csrf'), false);
  assert.equal(await rejected.text(), '');
});

test('pilot feed drops old responses on suspend; hidden, stale and expired screens cannot post', async t => {
  const frame = ready(), newer = { ...frame, revision: 5 };
  const old = deferred<Response>();
  const reads = [old.promise, Promise.resolve(offer(newer)), Promise.resolve(new Response(null, { status: 401 }))];
  const calls: string[] = [];
  const feed = createPilotFeed(async (url, init) => {
    assert.equal(url, pilotPath);
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.redirect, 'error');
    calls.push(init?.method ?? '');
    return reads.shift()!;
  });
  t.after(feed.suspend);
  const loading = feed.refresh();
  feed.suspend();
  await feed.refresh();
  old.resolve(offer(frame));
  await loading;
  assert.deepEqual(feed.get().frame, newer);
  assert.equal(feed.get().offered, true);
  await feed.submit(frame);
  feed.suspend();
  await feed.submit(newer);
  await feed.refresh();
  assert.equal(feed.get().link, 'expired');
  assert.equal(feed.get().frame, undefined);
  await feed.submit(newer);
  await feed.refresh();
  assert.deepEqual(calls, ['GET', 'GET', 'GET']);
});

function offer(view: PilotView) {
  return Response.json(view, { headers: { 'x-pilot-csrf': 'a'.repeat(43) } });
}

test('after a lost or superseded response the feed only rereads, even if a grant is offered again', async t => {
  for (const code of [0, 403, 409, 429, 503]) {
    const frame = ready(), calls: string[] = [];
    const seen = deferred<void>();
    const feed = createPilotFeed(async (_, init) => {
      calls.push(init!.method!);
      if (init!.method === 'POST') {
        assert.deepEqual(Object.keys(JSON.parse(String(init!.body))).sort(), ['generation', 'requestId', 'revision']);
        if (!code) throw Error('lost');
        return new Response(null, { status: code });
      }
      return offer(frame);
    });
    t.after(feed.suspend);
    feed.subscribe(() => { if (feed.get().link === 'online' && feed.get().notice) seen.resolve(); });
    await feed.refresh();
    await Promise.all([feed.submit(frame), feed.submit(frame)]);
    await seen.promise;
    assert.equal(feed.get().notice, [403, 409, 429].includes(code) ? 'superseded' : 'uncertain');
    assert.equal(feed.get().offered, false);
    await feed.submit(frame);
    assert.deepEqual(calls, ['GET', 'POST', 'GET']);
  }
});
