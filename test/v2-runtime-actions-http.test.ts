import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import test, { type TestContext } from 'node:test';
import { deferred } from '../src/v2/fakes.ts';
import {
  actionPath, previewDiffs, type ActionGrant, type ActionKind, type ActionOption, type ActionPort,
  type ActionRequest, type ActionResult,
} from '../src/v2/runtime-status/actions-contract.ts';
import { decodeActionMenu, decodeActionResult } from '../src/v2/runtime-status/decode-actions.ts';
import { openStatusServer, type RuntimeSnapshot, type StatusOptions } from '../src/v2/runtime-status/index.ts';
import { id } from './fixtures/owned.ts';

const projectId = id<'project'>(1);
const issueId = id<'issue'>(2);
const taskId = id<'task'>(3);
const accountId = id<'account'>(4);
const attemptId = id<'attempt'>(5);
const generation = id<'generation'>(6);
const optionId = 'b'.repeat(64);
const cursor = (rev: number) => generation + ':' + rev + ':' + rev.toString(16).padStart(64, '0');

function frame(revision = 1): RuntimeSnapshot {
  return {
    schemaVersion: 1, source: 'synthetic', generation, revision, cursor: cursor(revision),
    readOnly: false, observedAt: 100, paused: false,
    projects: [{ id: projectId, repositoryId: '123', repository: 'synthetic/project', policyRevision: 1,
      gate: 'idle', status: revision === 1 ? 'enabled' : 'paused',
      issues: [{ id: issueId, number: 123, title: '確認用', route: null, waitReason: null, retryAt: null }] }],
    tasks: [], accounts: [], agents: [], quota: [], reviews: [],
  };
}

const pause: ActionOption = { id: optionId, kind: 'pause', projectId, issueId: null, taskId: null, attemptId: null,
  route: null, diff: null, available: true, reason: null };

const selection: ActionOption = { ...pause, kind: 'select_issue_route', issueId,
  route: { agentId: id<'agent'>(7), providerId: id<'provider'>(8), accountId,
    poolIds: [id<'quotaPool'>(9)], model: 'synthetic-pro', effort: 'high' } };

// No actual session store, credential backend, provider or network service.
// Feed precise failures through the real loopback listener and framing.
async function rig(t: TestContext, options: Partial<StatusOptions> = {}) {
  const state = {
    frame: frame(), options: [structuredClone(pause)], received: [] as ActionRequest[],
    execute: async (grant: ActionGrant): Promise<ActionResult> => {
      assert.ok(grant.authorized());
      state.frame = frame(2);
      return { status: 'applied', cursor: state.frame.cursor, reason: null };
    },
  };
  const display: StatusOptions['display'] = {
    read: () => structuredClone(state.frame), continuous: () => true,
    publicStatus: () => ({ version: 1, status: 'idle' }),
  };
  const actions: ActionPort = {
    menu: () => ({ cursor: state.frame.cursor, actions: state.options }),
    execute(grant, command) {
      state.received.push(command);
      return state.execute(grant);
    },
  };
  const scope = { projects: [projectId], accounts: [accountId] };
  const server = await openStatusServer({ display, scope, actions, capabilities: ['pause'], ...options });
  t.after(() => server.close());
  const { origin } = server;
  const bootstrap = new URL(server.url).hash.slice(1);
  const login = await fetch(origin + '/api/v2/bootstrap', { method: 'POST',
    headers: { origin, 'sec-fetch-site': 'same-origin', 'x-preview-csrf': bootstrap } });
  assert.equal(login.status, 204);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const headers = { 'sec-fetch-site': 'same-origin', cookie };
  const get = (path: string = actionPath) => fetch(origin + path, { headers });
  const menu = await get();
  const proof = menu.headers.get('x-preview-csrf') ?? '';
  const postHeaders = { ...headers, origin, 'content-type': 'application/json', 'x-preview-csrf': proof };
  const payload = { cursor: cursor(1), optionId, requestId: randomUUID() };
  const post = (data: unknown = payload, extra: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(origin + actionPath, { method: 'POST', headers: { ...postHeaders, ...extra },
      body: typeof data === 'string' ? data : JSON.stringify(data), signal });
  return { ...server, display, scope, state, actions, proof, get, post, postHeaders, bootstrap, menu, payload };
}

test('read-only remains the default, an absent or empty operation grant never enables commands', async t => {
  const reader = await rig(t, { actions: undefined, capabilities: undefined });
  assert.equal(reader.menu.status, 404);
  assert.equal(reader.proof, '');
  assert.equal((await (await reader.get('/api/v2/snapshot')).json()).readOnly, true);
  assert.equal((await reader.post()).ok, false);
  const { display, scope, actions } = reader;
  for (const options of [{ actions }, { capabilities: ['pause'] as const },
    { actions, capabilities: ['pause', 'pause'] as const }]) {
    await assert.rejects(openStatusServer({ display, scope, ...options }), /preview_capabilities/);
  }
  const denied = await rig(t, { capabilities: [] });
  assert.equal(denied.menu.status, 403);
  assert.equal(denied.proof, '');
  assert.equal((await denied.post()).status, 403);
  assert.equal(denied.state.received.length, 0);
  assert.equal(reader.state.received.length, 0);
});

test('only the active session receives the command proof; no CORS, cross-use, bootstrap reuse or public detail', async t => {
  const f = await rig(t);
  const other = await rig(t);
  assert.equal(f.menu.status, 200);
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(f.proof) && f.proof !== other.proof && f.proof !== f.bootstrap);
  assert.equal(f.menu.headers.get('cache-control'), 'no-store');
  assert.equal(f.menu.headers.has('access-control-allow-origin'), false);
  assert.deepEqual(await f.menu.json(), { cursor: cursor(1), actions: [pause] });
  const visitor = await fetch(f.origin + actionPath, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(visitor.status, 401);
  assert.equal(visitor.headers.has('x-preview-csrf'), false);
  const brief = await fetch(f.origin + '/api/v2/status');
  assert.deepEqual(await brief.json(), { version: 1, status: 'idle' });
  assert.equal(brief.headers.has('x-preview-csrf'), false);
  assert.equal((await f.get('/api/v2/snapshot')).headers.has('x-preview-csrf'), false);
  for (const key of ['', f.bootstrap, other.proof]) assert.equal((await f.post(f.payload, { 'x-preview-csrf': key })).status, 403);
  for (const cookie of ['', other.postHeaders.cookie, f.postHeaders.cookie + '; ' + f.postHeaders.cookie]) {
    assert.equal((await f.post(f.payload, { cookie })).status, 401);
  }
  assert.equal(f.state.received.length, 0);
});

test('the command requires the exact local Origin, Host and same-origin fetch; no query, CORS or override channel', async t => {
  const f = await rig(t);
  for (const headers of [{ origin: 'null' }, { origin: '' }, { origin: 'https://example.invalid' },
    { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { forwarded: 'example' },
    { 'x-forwarded-host': 'example.invalid' }, { authorization: 'unsupported' }] as Record<string, string>[]) {
    assert.equal((await f.post(f.payload, headers)).status, 403);
  }
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const body = JSON.stringify(f.payload);
    const client = request(f.origin + actionPath, { method: 'POST', headers: { ...f.postHeaders,
      'content-length': Buffer.byteLength(body), host: '127.0.0.1:1' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    client.on('error', reject);
    client.end(body);
  });
  assert.equal(status, 403);
  assert.equal((await f.get(actionPath + '?operation=pause')).status, 400);
  for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const r = await fetch(f.origin + actionPath, { method, headers: f.postHeaders });
    assert.equal(r.status, 405);
    assert.equal(r.headers.has('access-control-allow-origin'), false);
  }
  assert.equal(f.state.received.length, 0);
});

test('media, body and exact command schema reject ambiguous identifiers, extra authority and oversized requests', async t => {
  const f = await rig(t);
  assert.equal((await f.post(f.payload, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await f.post(f.payload, { 'content-encoding': 'gzip' })).status, 415);
  assert.equal((await f.post('a'.repeat(1025))).status, 413);
  for (const body of ['{}', 'null', '[]', 'bad', { ...f.payload, requestId: 'wrong' },
    { ...f.payload, optionId: 10 }, { ...f.payload, cursor: '' },
    { ...f.payload, role: 'operator' }, { ...f.payload, launch: 'yes' }, { ...f.payload, taskId },
    '{"cursor":"duplicate",' + JSON.stringify(f.payload).slice(1)]) {
    const r = await f.post(body);
    assert.equal(r.status, 400);
    assert.equal(await r.text(), '');
  }
  assert.equal(f.state.received.length, 0);
});

test('pair of exact committed cursor and option is mandatory, including generation and root', async t => {
  const f = await rig(t);
  for (const stale of [cursor(2), cursor(1).replace(generation, randomUUID()), cursor(1).slice(0, -1) + '0']) {
    assert.equal((await f.post({ ...f.payload, cursor: stale })).status, 409);
  }
  assert.equal((await f.post({ ...f.payload, optionId: 'c'.repeat(64) })).status, 409);
  f.state.options = [{ ...pause, available: false, reason: 'unsupported' }];
  assert.equal((await f.post()).status, 403);
  f.state.frame = frame(2);
  assert.equal((await f.post()).status, 409);
  assert.equal(f.state.received.length, 0);
});

test('immutable server grants, not an offered ID or mutable startup values, limit role, project and route account', async t => {
  const capabilities: ActionKind[] = ['pause', 'select_issue_route'];
  const f = await rig(t, { capabilities });
  capabilities.push('disable');
  f.scope.accounts.push(id<'account'>(23));
  f.scope.projects.push(id<'project'>(24));
  for (const denied of [{ ...pause, kind: 'disable' as const },
    { ...selection, route: { ...selection.route!, accountId: id<'account'>(23) } }]) {
    f.state.options = [denied];
    assert.equal((await f.get()).status, 403);
    assert.equal((await f.post()).status, 403);
  }
  f.state.options = [{ ...pause, projectId: id<'project'>(24) }];
  const outside = await f.get();
  assert.equal(outside.ok, false);
  assert.equal(await outside.text(), '');
  assert.equal((await f.post()).ok, false);
  assert.equal(f.state.received.length, 0);
  f.state.options = [selection];
  // A faulty port reusing an ID for a different target must not silently
  // redirect the operator's previous selection, even with both capabilities.
  assert.equal((await f.post()).status, 409);
  assert.equal(f.state.received.length, 0);
  assert.equal((await f.get()).status, 200);
  f.state.execute = async grant => {
    assert.ok(Object.isFrozen(grant) && Object.isFrozen(grant.capabilities) && Object.isFrozen(grant.projects));
    assert.ok(grant.authorized());
    assert.deepEqual(grant.accounts, [accountId]);
    return { status: 'held', cursor: cursor(1), reason: 'quota_wait' };
  };
  const held = await f.post();
  assert.equal(held.status, 200);
  assert.deepEqual(await held.json(), { status: 'held', cursor: cursor(1), reason: 'quota_wait' });
});

test('a successful POST describes the committed tip; stale delivery cannot dispatch twice', async t => {
  const f = await rig(t);
  const r = await f.post(JSON.stringify(f.payload, null, 2), { 'content-type': 'application/json; charset=UTF-8' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.has('x-preview-csrf'), false);
  assert.deepEqual(await r.json(), { status: 'applied', cursor: cursor(2), reason: null });
  assert.deepEqual((await (await f.get('/api/v2/snapshot')).json()), frame(2));
  assert.equal((await f.post()).status, 409);
  assert.deepEqual(f.state.received, [f.payload]);
});

test('only a typed domain outcome escapes, not port diagnostics, uncommitted success or secret fields', async t => {
  const f = await rig(t);
  for (const reply of [
    async (): Promise<ActionResult> => { throw new Error('not-for-display'); },
    async () => ({ status: 'applied' as const, reason: null, cursor: cursor(2) }),
    async () => ({ status: 'rejected' as const, reason: 'invalid' as const, cursor: null, internal: 'not-for-display' }),
  ]) {
    f.state.execute = reply;
    const r = await f.post();
    assert.equal(r.status, 503);
    assert.equal(await r.text(), '');
  }
  f.state.options = [Object.assign({ ...pause }, { hidden: 'not-for-display' })];
  const r = await f.get();
  assert.equal(r.status, 503);
  assert.equal(await r.text(), '');
  assert.equal(r.headers.has('x-preview-csrf'), false);
});

test('disconnect does not release a pending operation; revocation fences work and response delivery', { timeout: 10_000 }, async t => {
  const f = await rig(t);
  const started = deferred<ActionGrant>();
  const release = deferred<void>();
  f.state.execute = async grant => {
    started.resolve(grant);
    await release.promise;
    return { status: 'held', cursor: cursor(1), reason: 'busy' };
  };
  const controller = new AbortController();
  const delivery = f.post(f.payload, {}, controller.signal);
  const grant = await started.promise;
  try {
    controller.abort();
    await assert.rejects(delivery);
    assert.equal((await f.post()).status, 429);
    assert.equal(f.state.received.length, 1);
    f.revoke();
    assert.equal(grant.authorized(), false);
    assert.equal((await f.post()).status, 401);
    assert.equal((await f.get()).status, 401);
  } finally { release.resolve(); }
});

test('in-flight expiry removes the controller grant and never returns a result to the expired session', { timeout: 10_000 }, async t => {
  const f = await rig(t, { ttlMs: 1000 });
  const started = deferred<ActionGrant>();
  const release = deferred<void>();
  f.state.execute = async grant => {
    started.resolve(grant);
    await release.promise;
    return { status: 'held', cursor: cursor(1), reason: 'storage_unknown' };
  };
  const delivery = f.post();
  const grant = await started.promise;
  try {
    await new Promise(done => setTimeout(done, 1050));
    assert.equal(grant.authorized(), false);
  } finally { release.resolve(); }
  const expired = await delivery;
  assert.equal(expired.status, 401);
  assert.equal(await expired.text(), '');
  assert.equal((await f.get()).status, 401);
});

test('wire decoder binds every review to the current task, exact attempt, checkpoint and safe diff bytes', () => {
  const s = frame();
  const checkpointId = id<'checkpoint'>(10);
  const { base, head, digest, body } = previewDiffs[0];
  s.tasks.push({ id: taskId, issueId, projectId, checkpointId, recovery: 'none', revision: 2,
    status: 'approval_required', waitReason: 'approval_required', stopReason: null,
    telemetry: { observedAt: null, freshness: 'unmeasured', validUntil: null, heartbeatAt: null },
    attempt: { id: attemptId, status: 'succeeded', number: 1, stage: 'implement', reservation: 'released',
      gateConfirmed: true, route: selection.route!, effectiveRoute: null, session: null, lastSequence: 1, pendingReports: 0 } });
  s.reviews.push({ taskId, checkpointId, diff: { base, head, digest }, verification: 'passed',
    approval: 'pending', approvalExpiresAt: null, draftPrId: null });
  const option: ActionOption = { ...pause, kind: 'approve', taskId, issueId, attemptId,
    diff: { base, head, digest, body, checkpointId } };
  const menu = (...actions: ActionOption[]) => decodeActionMenu({ cursor: s.cursor, actions }, s);
  assert.deepEqual(menu(option).actions, [option]);
  assert.throws(() => menu(option, option));
  for (const invalid of [{ ...option, attemptId: null }, { ...option, taskId: null }, { ...option, issueId: null },
    { ...option, diff: null }, { ...option, diff: { ...option.diff!, checkpointId: randomUUID() } },
    { ...option, diff: { ...option.diff!, body: 'unexpected' } },
    { ...selection, route: { ...selection.route!, model: 'unexpected' } }]) assert.throws(() => menu(invalid));
  for (const bad of [null, s.cursor, cursor(2).replace(generation, randomUUID())]) {
    assert.throws(() => decodeActionResult({ status: 'applied', reason: null, cursor: bad }, s));
  }
});
