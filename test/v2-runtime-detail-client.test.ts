import assert from 'node:assert/strict';
import test from 'node:test';
import { detailBytes, detailHeader, detailPath, detailRequest, summaries } from '../src/v2/runtime-status/detail-contract.ts';
import { readSessionDetail } from '../web/v2/runtime/session-detail.ts';
import { scenario } from './fixtures/runtime-status.ts';

test('detail lookup never puts selection IDs in the URL, uses the exact frame and omits credentials from diagnostics', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const task = frame.tasks.find(t => t.status === 'running')!;
  const selection = detailRequest(frame, task.id);
  const view = f.display.detail(f.scope, selection);
  const controller = new AbortController();
  const response = await readSessionDetail(frame, task.id, controller.signal, undefined, async (url, init) => {
    assert.equal(url, detailPath);
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.signal, controller.signal);
    assert.equal(init?.body, undefined);
    assert.deepEqual(JSON.parse(new Headers(init?.headers).get(detailHeader)!), selection);
    return Response.json(view);
  });
  assert.deepEqual(response, { status: 'ready', view });
  const read = (response: Response) => readSessionDetail(frame, task.id, controller.signal, view, async () => response);
  for (const status of [401, 403]) assert.deepEqual(await read(new Response('private', { status })), { status: 'expired' });
  const alternate = structuredClone(view);
  alternate.events[1]!.summary = summaries.progress.item;
  for (const bad of [
    new Response('private', { status: 409 }), Response.json(alternate), Response.json({ ...view, sessionId: task.id }),
    Response.json({ ...view, raw: 'not-for-display' }), new Response(JSON.stringify(view)),
    Response.json(view, { headers: { 'content-length': String(detailBytes + 1) } }),
    new Response(new Uint8Array([0xc3, 0x28]), { headers: { 'content-type': 'application/json' } }),
  ]) assert.deepEqual(await read(bad), { status: 'unavailable' });
  controller.abort();
  assert.deepEqual(await read(Response.json(view)), { status: 'unavailable' });
});

test('a detail stream is cancelled at the UTF-8 byte limit even without a declared size', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const task = frame.tasks.find(t => t.status === 'running')!;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(c) { c.enqueue(new TextEncoder().encode('漢'.repeat(detailBytes / 2))); },
    cancel() { cancelled = true; },
  });
  const response = new Response(stream, { headers: { 'content-type': 'application/json' } });
  const result = await readSessionDetail(frame, task.id, new AbortController().signal, undefined, async () => response);
  assert.equal(cancelled, true);
  assert.deepEqual(result, { status: 'unavailable' });
});

test('a different SSE commit cannot rewrite an already displayed event on the same attempt', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const task = frame.tasks.find(t => t.status === 'running')!;
  const previous = f.display.detail(f.scope, detailRequest(frame, task.id));
  f.sample(); // unrelated quota change
  const next = f.display.read(f.scope);
  const current = f.display.detail(f.scope, detailRequest(next, task.id));
  assert.notEqual(current.cursor, previous.cursor);
  const read = (body: typeof current) => readSessionDetail(next, task.id, new AbortController().signal,
    previous, async () => Response.json(body));
  assert.deepEqual(await read(current), { status: 'ready', view: current });
  const changed = structuredClone(current);
  changed.events[1]!.summary = summaries.progress.item;
  assert.deepEqual(await read(changed), { status: 'unavailable' });

  const session = next.tasks.find(t => t.id === task.id)!.attempt!.session!;
  const attempt = next.tasks.find(t => t.id === task.id)!.attempt!;
  const extra = { ...current.events[1]!, sequence: ++session.lastSequence, summary: summaries.progress.item };
  attempt.lastSequence++;
  session.progressEvents++;
  session.history!.push({ sequence: extra.sequence, kind: extra.kind, occurredAt: extra.occurredAt });
  current.events.push(extra);
  assert.deepEqual(await read(current), { status: 'ready', view: current });
});

test('a late response cannot revive an aborted selection after another selection has loaded', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const tasks = frame.tasks.filter(t => t.attempt?.session);
  const first = f.display.detail(f.scope, detailRequest(frame, tasks[0]!.id));
  const second = f.display.detail(f.scope, detailRequest(frame, tasks[1]!.id));
  const controller = new AbortController();
  let reply!: (response: Response) => void;
  const pending = readSessionDetail(frame, first.taskId, controller.signal, undefined,
    () => new Promise<Response>(resolve => { reply = resolve; }));
  controller.abort();
  const next = await readSessionDetail(frame, second.taskId, new AbortController().signal, undefined,
    async () => Response.json(second));
  assert.deepEqual(next, { status: 'ready', view: second });
  reply(Response.json(first));
  assert.deepEqual(await pending, { status: 'unavailable' });
});

test('expiring a review at the same cursor removes only the check breakdown', async t => {
  const { controlScenario } = await import('./fixtures/runtime-controls.ts');
  let now = Date.now();
  const f = await controlScenario(() => now, {}, { workbench: true });
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const review = frame.reviews.find(r => r.verification === 'passed')!;
  const target = detailRequest(frame, review.taskId);
  const previous = f.display.detail(f.scope, target);
  assert.equal(previous.verification.copyTarget, 'action');
  now = review.independent!.validUntil;
  const expired = f.display.read(f.scope);
  assert.equal(expired.cursor, frame.cursor);
  const current = f.display.detail(f.scope, target);
  assert.equal(current.verification.copyTarget, undefined);
  const read = (body: unknown) => readSessionDetail(expired, review.taskId, new AbortController().signal,
    previous, async () => Response.json(body));
  assert.equal((await read(current)).status, 'ready');
  assert.equal((await read(previous)).status, 'unavailable');
});

test('a delayed detail response cannot retain copy checks between the deadline and the next SSE tick', async t => {
  const { controlScenario } = await import('./fixtures/runtime-controls.ts');
  const now = Date.now();
  const f = await controlScenario(() => now, {}, { workbench: true });
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const review = frame.reviews.find(r => r.verification === 'failed')!;
  const previous = f.display.detail(f.scope, detailRequest(frame, review.taskId));
  assert.equal(previous.verification.copyTarget, 'link');
  const expired = structuredClone(previous);
  delete expired.verification.copyTarget;
  t.mock.method(Date, 'now', () => review.independent!.validUntil);
  for (const body of [previous, expired]) {
    const result = await readSessionDetail(frame, review.taskId, new AbortController().signal,
      previous, async () => Response.json(body));
    assert.deepEqual(result, { status: 'ready', view: expired });
  }
  const forged = { ...previous.verification, copyTarget: 'action' };
  assert.equal((await readSessionDetail(frame, review.taskId, new AbortController().signal,
    previous, async () => Response.json({ ...previous, verification: forged }))).status, 'unavailable');
});
