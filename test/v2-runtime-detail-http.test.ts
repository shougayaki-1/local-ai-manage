import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { historyPaths } from '../src/v2/runtime-status/contract.ts';
import { decodeDetail, detailBytes, detailHeader, detailPath, detailRequest } from '../src/v2/runtime-status/detail-contract.ts';
import { openStatusServer, type StatusOptions } from '../src/v2/runtime-status/server.ts';
import { scenario } from './fixtures/runtime-status.ts';

async function setup(t: TestContext) {
  const f = await scenario();
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const target = detailRequest(frame, frame.tasks.find(task => task.checkpointId)!.id);
  const other = detailRequest(frame, frame.tasks.find(task => task.attempt?.session && task.projectId !== target.projectId)!.id);
  const raw = JSON.stringify(target);
  const headers = { 'sec-fetch-site': 'same-origin', [detailHeader]: raw };
  async function start(options: Partial<StatusOptions> = {}) {
    const server = await openStatusServer({ ...f, ...options });
    const { origin } = server;
    t.after(() => server.close());
    const secret = new URL(server.url).hash.slice(1);
    const login = await fetch(origin + '/api/v2/bootstrap', { method: 'POST',
      headers: { origin, 'sec-fetch-site': 'same-origin', 'x-preview-csrf': secret } });
    assert.equal(login.status, 204);
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const auth = { ...headers, cookie };
    async function read(status: number, h: Record<string, string> = auth, path = detailPath, method = 'GET') {
      const res = await fetch(origin + path, { headers: h, method });
      const body = await res.text();
      assert.equal(res.status, status);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('access-control-allow-origin'), null);
      if (status !== 200) { assert.equal(body, ''); return; }
      assert.equal(new URL(res.url).search, '');
      assert.ok(!body.includes(secret) && !body.includes(cookie.split('=')[1]!));
      assert.doesNotMatch(body, /not-for-display|private-session|messageRef|diagnosticRef|nativeId/);
      assert.match(res.headers.get('content-type')!, /^application\/json/);
      if (path === detailPath) assert.ok(Buffer.byteLength(body) <= detailBytes);
      return JSON.parse(body);
    }
    return { ...server, auth, read };
  }
  const display: StatusOptions['display'] = {
    publicStatus: () => f.display.publicStatus(),
    continuous: (cursor, until) => f.display.continuous(cursor, until),
    read: scope => f.display.read(scope),
    detail: (scope, input) => f.display.detail(scope, input),
  };
  return { f, start, target, other, raw, headers, frame, display };
}

test('session detail uses only same-origin authenticated GET, no URL capability, repeatable without writes', async t => {
  const { f, start, target, headers, raw, frame } = await setup(t);
  const { auth, read, origin } = await start();
  await read(401, headers);
  await read(403, { ...auth, origin: 'https://example.invalid' });
  await read(403, { ...auth, 'sec-fetch-site': 'cross-site' });
  await read(403, { cookie: auth.cookie, [detailHeader]: raw });
  await read(401, { ...auth, cookie: auth.cookie + '; ' + auth.cookie });
  await read(405, auth, detailPath, 'POST');
  await read(400, auth, detailPath + '?cursor=unused');
  await read(400, { cookie: auth.cookie, 'sec-fetch-site': 'same-origin' });
  for (const bad of ['{', 'x'.repeat(1025), JSON.stringify({ ...target, body: 'forbidden' }),
    '{"cursor":"' + target.cursor + '",' + raw.slice(1)]) await read(400, { ...auth, [detailHeader]: bad });
  // Use two physical header lines whose comma-joined value would itself be valid JSON.
  const split = raw.indexOf(',');
  await new Promise<void>((resolve, reject) => {
    request(origin + detailPath, { headers: { ...auth, [detailHeader]: [raw.slice(0, split), raw.slice(split + 1)] } }, res => {
      let size = 0;
      res.on('data', chunk => { size += chunk.length; });
      res.on('end', () => {
        if (res.statusCode === 400 && !size) resolve();
        else reject(Error('duplicate detail header accepted'));
      });
    }).on('error', reject).end();
  });
  const saved = f.display.detail(f.scope, target);
  assert.deepEqual(decodeDetail(await read(200, { ...auth, origin }), target, frame), saved);
  assert.deepEqual(await read(200), saved);
  assert.equal(f.display.read(f.scope).cursor, target.cursor);
});

test('session detail rejects swapped bindings and stale cursor, then accepts a refreshed selection', async t => {
  const { f, start, target, other } = await setup(t);
  const { auth, read } = await start();
  for (const key of ['taskId', 'sessionId', 'projectId', 'accountId', 'checkpointId', 'attemptId', 'digest'] as const) {
    const value = key === 'digest' ? 'sha256:' + 'a'.repeat(64) : other[key] && other[key] !== target[key] ? other[key] : randomUUID();
    await read(409, { ...auth, [detailHeader]: JSON.stringify({ ...target, [key]: value }) });
  }
  f.sample();
  await read(409);
  const next = await read(200, auth, historyPaths.snapshot);
  const fresh = detailRequest(next, target.taskId);
  assert.notEqual(fresh.cursor, target.cursor);
  assert.deepEqual(await read(200, { ...auth, [detailHeader]: JSON.stringify(fresh) }), f.display.detail(f.scope, fresh));
});

test('session detail respects both project and account scope even with an overbroad reader', async t => {
  const { f, start, display, target, frame } = await setup(t);
  for (const scope of [
    { ...f.scope, projects: f.scope.projects.filter(id => id !== target.projectId) },
    { ...f.scope, accounts: f.scope.accounts.filter(id => id !== target.accountId) },
  ]) {
    let accessed = false;
    const detail = () => { accessed = true; return f.display.detail(f.scope, target); };
    for (const read of [display.read, () => structuredClone(frame)]) {
      const server = await start({ scope, display: { ...display, read, detail } });
      await server.read(409);
    }
    assert.equal(accessed, false);
  }
});

test('session detail never serializes unbound, corrupt or diagnostic records from a display', async t => {
  const { f, start, target, other, display } = await setup(t);
  const saved = f.display.detail(f.scope, target);
  const foreign = f.display.detail(f.scope, other);
  let result = saved;
  const server = await start({ display: { ...display, detail: (_, input) => {
    Object.assign(input, other);
    return result;
  } } });
  for (const bad of [foreign, { ...saved, sessionId: other.sessionId }, { ...saved, diagnostic: 'private-session' },
    { ...saved, verification: { ...saved.verification, summary: 'private-session' } },
    { ...saved, events: saved.events.map(e => ({ ...e, summary: 'private-session' })) },
    { ...saved, toJSON: () => ({ secret: 'private-session' }) }]) {
    result = bad;
    await server.read(409);
  }
  result = saved;
  assert.deepEqual(await server.read(200), saved);
  const absent = await start({ display: { ...display, detail: undefined } });
  await absent.read(404);
});

test('session detail rechecks authority after reading, during revocation and after expiry', async t => {
  const { f, start, display, target } = await setup(t);
  const saved = f.display.detail(f.scope, target);
  const active = await start({ display: { ...display, detail: () => { active.revoke(); return saved; } } });
  await active.read(401);
  await active.read(401);
  const expired = await start({ ttlMs: 5 });
  await delay(15);
  await expired.read(401);
});

test('only a review-enabled history preview returns the saved synthetic check target', async t => {
  const { controlScenario } = await import('./fixtures/runtime-controls.ts');
  const f = await controlScenario(Date.now, {}, { workbench: true });
  t.after(f.close);
  const { start } = await setup(t);
  const frame = f.display.read(f.scope);
  const review = frame.reviews.find(r => r.verification === 'failed')!;
  const req = detailRequest(frame, review.taskId);
  for (const capabilities of [undefined, ['pause'] as const, f.capabilities]) {
    const preview = await start({ display: f.display, scope: f.scope, capabilities,
      actions: capabilities ? f.actions : undefined });
    const body = await preview.read(200, { ...preview.auth, [detailHeader]: JSON.stringify(req) });
    assert.equal(body.verification.copyTarget, capabilities === f.capabilities ? 'link' : undefined);
    assert.equal(body.verification.status, 'failed');
    assert.equal(body.verification.log, 'unavailable');
  }
});
