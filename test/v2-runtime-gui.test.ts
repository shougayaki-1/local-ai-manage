import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RuntimeSnapshot } from '../src/v2/runtime-status/contract.ts';
import { createFeed } from '../web/v2/runtime/feed.ts';
import { freshness, gateState, poolWindow, quotaWait, reason, reconciling, reserveState } from '../web/v2/runtime/presentation.ts';

function empty(revision: number, observedAt = 100) {
  const generation = '195cac02-91f5-4a88-bc57-783808f2fb5f';
  return {
    schemaVersion: 1, source: 'synthetic', readOnly: true, generation, revision, observedAt, paused: false,
    cursor: [generation, revision, 'a'.repeat(64)].join(':'),
    projects: [], tasks: [], agents: [], accounts: [], quota: [], reviews: [],
  } satisfies RuntimeSnapshot;
}
class Stream extends EventTarget {
  closed = false;
  close() { this.closed = true; }
  send<T extends { cursor: string }>(data: T, lastEventId = data.cursor) {
    this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(data), lastEventId }));
  }
}
function rig() {
  const streams: Stream[] = [];
  const calls: string[] = [];
  const state = { response: async (): Promise<Response> => Response.json(empty(5)) };
  const feed = createFeed({
    async fetch(url, options) {
      calls.push(url);
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.redirect, 'error');
      assert.equal(options.method ?? 'GET', 'GET');
      return state.response();
    },
    stream(url) {
      calls.push(url);
      const stream = new Stream();
      streams.push(stream);
      return stream as unknown as EventSource;
    },
  });
  return { feed, state, calls, latest: () => streams.at(-1)! };
}

test('GUI only publishes whole verified snapshots and never passes authentication data in URLs', async t => {
  const { feed, latest, calls } = rig(); t.after(feed.dispose);
  const seen: number[] = [];
  const unsubscribe = feed.subscribe(() => { const data = feed.get().snapshot; if (data) seen.push(data.revision); });
  t.after(unsubscribe);
  await feed.refresh();
  assert.deepEqual(calls, ['/api/v2/history/snapshot', '/api/v2/history/events']);
  latest().send(empty(5, 101));
  latest().send({ ...empty(6, 102), paused: true });
  assert.equal(feed.get().link, 'live');
  assert.equal(feed.get().snapshot?.paused, true);
  latest().send(empty(5, 103));
  assert.equal(feed.get().link, 'invalid');
  assert.ok(latest().closed);
  assert.deepEqual(seen, [5, 5, 6, 6]);
});

test('GUI discards gaps and resynchronizes with a full GET; superseded streams cannot update, expire or reset it', async t => {
  const { feed, latest, state } = rig(); t.after(feed.dispose);
  await feed.refresh();
  const old = latest();
  old.send(empty(7));
  assert.equal(feed.get().snapshot?.revision, 5);
  assert.equal(feed.get().link, 'refreshing');
  state.response = async () => Response.json(empty(11));
  await feed.refresh();
  latest().send(empty(11));
  old.send(empty(12));
  old.dispatchEvent(new Event('expired'));
  old.dispatchEvent(new Event('reset'));
  assert.equal(feed.get().snapshot?.revision, 11);
  assert.equal(feed.get().link, 'live');
  latest().dispatchEvent(new Event('reset'));
  assert.ok(latest().closed);
  assert.equal(feed.get().link, 'refreshing');
});

test('A suspended tab clears its UI but never accepts an older or incompatible replacement on return', async t => {
  const { feed, latest, state } = rig(); t.after(feed.dispose);
  await feed.refresh();
  latest().send(empty(6));
  feed.suspend();
  assert.equal(feed.get().snapshot, undefined);
  await feed.refresh(); // GET at revision five.
  assert.equal(feed.get().link, 'invalid');
  assert.equal(feed.get().snapshot, undefined);
  state.response = async () => Response.json({ ...empty(6), paused: true });
  await feed.refresh();
  assert.equal(feed.get().link, 'invalid');
  assert.equal(feed.get().snapshot, undefined);
  state.response = async () => Response.json(empty(6, 115));
  await feed.refresh();
  latest().send(empty(6, 116));
  assert.equal(feed.get().link, 'live');
});

test('An event ID mismatch, malformed packet, future observation or ambiguous same-revision change fails closed', async t => {
  const { feed, latest } = rig(); t.after(feed.dispose);
  for (const [data, cursor] of [[empty(6), empty(5).cursor], [empty(6, Date.now() + 60000), undefined],
    [{ ...empty(5), paused: true }, undefined], [{ ...empty(6), hidden: 'not allowed' }, undefined]] as const) {
    await feed.refresh();
    latest().send(data, cursor);
    assert.equal(feed.get().snapshot?.revision, 5);
    assert.ok(latest().closed);
    assert.equal(feed.get().link, 'invalid');
  }
});

test('SSE authorization expiration and a failed authenticated re-fetch purge all displayed details without retry', async t => {
  for (const code of [0, 401, 403]) {
    const { feed, latest, state, calls } = rig(); t.after(feed.dispose);
    await feed.refresh(); latest().send(empty(5));
    if (code) {
      state.response = async () => new Response(null, { status: code });
      latest().dispatchEvent(new Event('error'));
      assert.equal(feed.get().link, 'offline');
      await feed.refresh();
    } else latest().dispatchEvent(new Event('expired'));
    assert.deepEqual(feed.get(), { link: 'expired' });
    const count = calls.length;
    await feed.refresh();
    assert.equal(calls.length, count);
    assert.ok(latest().closed);
  }
});

test('Silent event streams lose live status; receipt of a complete packet resets the timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { feed, latest } = rig(); t.after(feed.dispose);
  await feed.refresh(); latest().send(empty(6));
  t.mock.timers.tick(14000);
  latest().send(empty(6, 101));
  t.mock.timers.tick(14000);
  assert.equal(feed.get().link, 'live');
  t.mock.timers.tick(1001);
  assert.ok(latest().closed);
  assert.equal(feed.get().link, 'offline');
});

test('Overlapping reloads are cancelled; a late unauthorized result cannot erase a newer authorized view', async t => {
  const { feed, latest, state } = rig(); t.after(feed.dispose);
  let finish!: (response: Response) => void;
  const old = new Promise<Response>(resolve => { finish = resolve; });
  state.response = () => old;
  const pending = feed.refresh();
  state.response = async () => Response.json(empty(10));
  await feed.refresh();
  latest().send(empty(10, 101));
  finish(new Response(null, { status: 401 }));
  await pending;
  assert.equal(feed.get().snapshot?.revision, 10);
  assert.equal(feed.get().link, 'live');
});

test('Japanese states do not conflate unknown, unmeasured, stale, unavailable or pending; preserve error identifiers', () => {
  assert.equal(new Set(Object.values(freshness)).size, 6);
  assert.match(reason('content_safety'), /安全.+content_safety/);
  assert.match(reason('copyright_filter'), /著作権.+copyright_filter/);
  assert.match(reason('unknown_agent_error'), /原因不明.+unknown_agent_error/);
});

test('A timed-out GET has no authority over a recovered connection, even if the original transport ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { feed, latest, state } = rig(); t.after(feed.dispose);
  await feed.refresh(); latest().send(empty(6));
  let finish!: (response: Response) => void;
  state.response = () => new Promise<Response>(resolve => { finish = resolve; });
  const pending = feed.refresh();
  t.mock.timers.tick(12001);
  assert.equal(feed.get().link, 'offline');
  assert.equal(feed.get().snapshot?.revision, 6);
  state.response = async () => Response.json(empty(7));
  await feed.refresh(); latest().send(empty(7, 105));
  finish(Response.json(empty(99, 110)));
  await pending;
  assert.equal(feed.get().link, 'live');
  assert.equal(feed.get().snapshot?.revision, 7);
});

test('Revision continuity does not authorize a lineage change; old errors cannot reconnect after expiry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { feed, latest, calls } = rig(); t.after(feed.dispose);
  await feed.refresh(); latest().send(empty(5));
  const replacement = empty(6);
  replacement.generation = '1632c139-4917-4f6b-9fcb-01614404563b';
  replacement.cursor = [replacement.generation, replacement.revision, 'a'.repeat(64)].join(':');
  latest().send(replacement);
  assert.equal(feed.get().snapshot?.revision, 5);
  assert.equal(feed.get().link, 'invalid');
  await feed.refresh(); latest().dispatchEvent(new Event('expired'));
  const count = calls.length;
  latest().dispatchEvent(new Event('error'));
  t.mock.timers.tick(30000);
  feed.suspend(); await feed.refresh();
  assert.deepEqual(feed.get(), { link: 'expired' });
  assert.equal(calls.length, count);
});

test('Queued proposals can wait on a shared pool or reconciliation without inventing an Attempt or approval', () => {
  const waiting = { status: 'queued', waitReason: 'quota_wait', recovery: 'none' } as const;
  assert.equal(quotaWait(waiting), true);
  assert.equal(reconciling(waiting), false);
  assert.equal(quotaWait({ ...waiting, waitReason: 'auth_error' }), false);
  assert.equal(quotaWait({ ...waiting, status: 'completed' }), false);
  assert.equal(reconciling({ ...waiting, waitReason: 'reconciling' }), true);
  assert.equal(poolWindow('week'), '週間枠');
  assert.equal(poolWindow('6h'), '6h');
});

test('Launch permission still occupies the Gate; a released Domain reservation is not a Gate receipt', () => {
  assert.equal(gateState.released, '起動許可済み（占有中）');
  assert.notEqual(gateState.released, gateState.idle);
  assert.notEqual(gateState.released, reserveState.released);
  assert.equal(reserveState.released, '解放済み');
  assert.equal(gateState.idle, '予約なし');
});
