import assert from 'node:assert/strict';
import { request } from 'node:http';
import test, { type TestContext } from 'node:test';
import { decodeSnapshot, openStatusServer, type StatusOptions } from '../src/v2/runtime-status/index.ts';
import { historyPaths, statusPaths } from '../src/v2/runtime-status/contract.ts';
import { scenario } from './fixtures/runtime-status.ts';

async function local(t: TestContext, options: Partial<StatusOptions> = {}) {
  const f = await scenario();
  const server = await openStatusServer({ display: f.display, scope: f.scope, intervalMs: 30, ...options });
  t.after(async () => { await server.close(); await f.close(); });
  const { origin } = server;
  const exchange = { origin, 'x-preview-csrf': new URL(server.url).hash.slice(1), 'sec-fetch-site': 'same-origin' };
  function login(headers: Record<string, string> = exchange) {
    return fetch(origin + '/api/v2/bootstrap', { method: 'POST', headers });
  }
  async function auth() {
    const response = await login();
    assert.equal(response.status, 204);
    const value = response.headers.get('set-cookie')!;
    assert.match(value, /Path=\/; HttpOnly; SameSite=Strict/);
    return { cookie: value.split(';')[0]!, 'sec-fetch-site': 'same-origin' };
  }
  return { ...server, ...f, origin, login, auth, exchange };
}

async function events(response: Response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /text\/event-stream/);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  return {
    async frame() {
      while (!buffer.includes('\n\n')) {
        const { done, value } = await reader.read();
        assert.ok(!done, 'unexpected stream end');
        buffer += value;
      }
      const boundary = buffer.indexOf('\n\n');
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      return frame;
    },
    close: () => reader.cancel(),
  };
}

test('synthetic loopback: one-use client capability, same-origin bootstrap, strict cookies, no CORS, no URL secrets', async t => {
  const f = await local(t);
  const landing = await fetch(f.origin + '/bootstrap');
  assert.equal(landing.status, 200);
  assert.doesNotMatch(await landing.text(), /#|token/i);
  assert.match(landing.headers.get('content-security-policy')!, /script-src 'self';/);
  assert.equal(landing.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(landing.headers.get('access-control-allow-origin'), null);
  assert.equal((await fetch(f.origin + '/api/v2/snapshot')).status, 401);
  assert.equal((await fetch(f.origin + '/api/v2/events')).status, 401);
  assert.equal((await fetch(f.origin + '/api/v2/snapshot?token=unused')).status, 400);
  assert.equal((await f.login({ ...f.exchange, origin: 'http://example.invalid' })).status, 403);
  assert.equal((await f.login({ ...f.exchange, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await f.login({ ...f.exchange, 'x-preview-csrf': 'untrusted' })).status, 403);
  const headers = await f.auth();
  assert.equal((await f.login()).status, 403);
  const response = await fetch(f.origin + '/api/v2/snapshot', { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(decodeSnapshot(await response.json()).cursor, f.display.read(f.scope).cursor);
  assert.equal((await fetch(f.origin + '/api/v2/snapshot', { headers: { ...headers, origin: 'null' } })).status, 403);
  assert.equal((await fetch(f.origin + '/api/v2/snapshot', { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 403);
  f.revoke();
  assert.equal((await fetch(f.origin + '/api/v2/snapshot', { headers })).status, 401);
});

test('Host bound to actual loopback port, missing runtime authority and operation methods fail closed', async t => {
  const f = await local(t);
  const headers = await f.auth();
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const q = request(f.origin + '/api/v2/snapshot', { headers: { ...headers, host: '127.0.0.1:1' } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    q.on('error', reject);
    q.end();
  });
  assert.equal(status, 403);
  for (const operation of ['pause', 'issue', 'approval', 'publish']) {
    const response = await fetch(f.origin + '/api/v2/' + operation, { method: 'POST', headers });
    assert.equal(response.status, 405);
  }
  assert.equal((await fetch(f.origin + '/.git/config', { headers })).status, 404);
});

test('external status uses an independent enum only, even with extra internal fields; failures leak no errors', async t => {
  const f = await local(t, { display: {
    read() { throw new Error('not-for-display'); },
    continuous: () => true,
    publicStatus() { return { status: 'idle', version: 1, credentialRef: 'not-for-display', internal: {} }; },
  } });
  const response = await fetch(f.origin + '/api/v2/status');
  assert.deepEqual(await response.json(), { status: 'idle', version: 1 });
  const failed = await fetch(f.origin + '/api/v2/snapshot', { headers: await f.auth() });
  assert.equal(failed.status, 503);
  assert.equal(await failed.text(), '');
});

test('session details are opt-in for both GET and SSE, with the same auth and revocation as summaries', async t => {
  const f = await local(t);
  for (const path of Object.values(historyPaths)) assert.equal((await fetch(f.origin + path)).status, 401);
  const headers = await f.auth();
  for (const path of Object.values(historyPaths)) {
    assert.equal((await fetch(f.origin + path, { headers: { ...headers, 'sec-fetch-site': 'cross-site' } })).status, 403);
  }
  for (const paths of [historyPaths, statusPaths, historyPaths]) {
    const response = await fetch(f.origin + paths.snapshot, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const snapshot = decodeSnapshot(await response.json());
    const watcher = await events(await fetch(f.origin + paths.events, { headers, signal: AbortSignal.timeout(6000) }));
    const frame = decodeSnapshot(JSON.parse((await watcher.frame()).split('\n')[2]!.slice(6)), snapshot);
    await watcher.close();
    const sessions = frame.tasks.flatMap(t => t.attempt?.session ? [t.attempt.session] : []);
    assert.ok(sessions.length > 0);
    assert.ok(sessions.every(s => Object.hasOwn(s, 'history') === (paths === historyPaths)));
    assert.doesNotMatch(JSON.stringify(frame), /nativeId|diagnosticRef|messageRef|private-session/);
  }
  f.revoke();
  for (const path of Object.values(historyPaths)) assert.equal((await fetch(f.origin + path, { headers })).status, 401);
});

test('SSE full replacement, no-op frames, verified reconnect, gap reset, rollback refusal and revocation', { timeout: 15_000 }, async t => {
  const f = await local(t);
  const headers = await f.auth();
  const connect = (cursor?: string) => fetch(f.origin + historyPaths.events, {
    headers: { ...headers, ...(cursor !== undefined ? { 'Last-Event-ID': cursor } : {}) },
    signal: AbortSignal.timeout(7000),
  }).then(events);
  const current = f.display.read(f.scope);
  const first = await connect();
  const raw = await first.frame();
  const parts = raw.split('\n');
  assert.equal(parts[0], 'event: snapshot');
  assert.equal(parts[1], 'id: ' + current.cursor);
  const full = decodeSnapshot(JSON.parse(parts[2]!.slice(6)), current);
  const unchanged = await first.frame();
  assert.equal(decodeSnapshot(JSON.parse(unchanged.split('\n')[2]!.slice(6)), full).revision, current.revision);
  await first.close();
  f.sample();
  const second = await connect(current.cursor);
  assert.equal((await second.frame()).split('\n')[1], 'id: ' + f.display.read(f.scope).cursor);
  await second.close();
  f.sample();
  const tip = f.display.read(f.scope);
  for (const cursor of [current.cursor, 'bad', tip.cursor.slice(0, -64) + '0'.repeat(64)]) {
    const gap = await connect(cursor);
    assert.equal(await gap.frame(), 'event: reset\ndata: {}');
    await gap.close();
  }
  const last = await connect(tip.cursor);
  assert.match(await last.frame(), /^event: snapshot/);
  f.revoke();
  assert.equal(await last.frame(), 'event: expired\ndata: {}');
  await last.close();
});

test('idle streams expire without requiring a new revision or a heartbeat', { timeout: 10_000 }, async t => {
  const f = await local(t, { ttlMs: 800, intervalMs: 5000 });
  const headers = await f.auth();
  const watcher = await events(await fetch(f.origin + '/api/v2/events', { headers, signal: AbortSignal.timeout(6000) }));
  assert.match(await watcher.frame(), /^event: snapshot/);
  assert.equal(await watcher.frame(), 'event: expired\ndata: {}');
  await watcher.close();
  assert.equal((await fetch(f.origin + '/api/v2/snapshot', { headers })).status, 401);
});
