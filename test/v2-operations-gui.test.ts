import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settled } from 'node:timers/promises';
import { actionPath, previewDiffs, type ActionOption } from '../src/v2/runtime-status/actions-contract.ts';
import type { RuntimeSnapshot } from '../src/v2/runtime-status/contract.ts';
import type { View } from '../web/v2/runtime/feed.ts';
import { createOperations } from '../web/v2/runtime/operations.ts';
import { appliedLabel, controlLabel, draftLabels, operationReason } from '../web/v2/runtime/operation-labels.ts';
import { blocked } from '../web/v2/runtime/validate-operations.ts';

const generation = 'f29df16f-1ca2-44ac-ad00-f48e6edda7bf';
const projectId = 'd05c1515-258e-49fd-a108-040ab063b17a';
const syntheticToken = 'x'.repeat(43);
function frame(revision = 1): RuntimeSnapshot {
  return {
    schemaVersion: 1, source: 'synthetic', readOnly: false, generation, revision, observedAt: 100, paused: false,
    cursor: [generation, revision, 'a'.repeat(64)].join(':'),
    projects: [{ id: projectId, repositoryId: '123', repository: null, policyRevision: 1, status: 'enabled', gate: 'idle', issues: [] }],
    tasks: [], accounts: [], agents: [], quota: [], reviews: [],
  };
}
const pause: ActionOption = {
  id: 'd'.repeat(64), kind: 'pause', projectId, issueId: null, taskId: null, attemptId: null,
  available: true, reason: null, route: null, diff: null,
};
const menu = (s: RuntimeSnapshot, option = pause) =>
  Response.json({ cursor: s.cursor, actions: [option] }, { headers: { 'X-Preview-CSRF': syntheticToken } });

function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { resolve, promise };
}

function rig(snapshot = frame()) {
  let view: View = { link: 'live', snapshot };
  const listeners = new Set<() => void>();
  const calls: { url: string; options: RequestInit }[] = [];
  const server = {
    reads: 0,
    get: async (): Promise<Response> => menu(view.snapshot!),
    submit: async (): Promise<Response> => Response.json({ cursor: frame(2).cursor, status: 'applied', reason: null }),
  };
  function set(next: View) { view = next; for (const listen of listeners) listen(); }
  const operator = createOperations({
    get: () => view,
    expire: () => set({ link: 'expired' }),
    async refresh() { server.reads++; set({ ...view, link: 'refreshing' }); },
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  }, async (url, options) => {
    calls.push({ url, options });
    return options.method === 'POST' ? server.submit() : server.get();
  });
  return {
    operator, server, calls, set, view: () => view,
    live: (s = frame()) => set({ link: 'live', snapshot: s }),
    option: () => operator.get().menu!.actions[0]!,
    writes: () => calls.filter(c => c.options.method === 'POST'),
  };
}

test('controls never load in read-only preview and never become available during a reconnect', async t => {
  const r = rig({ ...frame(), readOnly: true }); t.after(r.operator.start());
  await settled();
  assert.equal(r.calls.length, 0);
  assert.equal(r.operator.get().stage, 'hidden');
  r.live(); await settled();
  const old = r.option();
  r.set({ link: 'offline', snapshot: frame() });
  assert.equal(r.operator.get().menu, undefined);
  await r.operator.send(old);
  r.live(); await settled();
  await r.operator.send(old);
  await r.operator.send({ ...r.option() });
  assert.equal(r.writes().length, 0);
});

test('one exact intent only; a successful POST is not a committed view or an approval', async t => {
  const r = rig(); t.after(r.operator.start()); await settled();
  const old = r.option();
  const sending = r.operator.send(old);
  await r.operator.send(old);
  await sending;
  assert.equal(r.writes().length, 1);
  assert.equal(r.server.reads, 1);
  for (const { url, options } of r.calls) {
    assert.equal(url, actionPath);
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
  }
  const write = r.writes()[0]!.options;
  const intent = JSON.parse(String(write.body));
  assert.deepEqual(Object.keys(intent).sort(), ['cursor', 'optionId', 'requestId']);
  assert.equal(intent.optionId, old.id);
  assert.equal(intent.cursor, frame().cursor);
  assert.match(intent.requestId, /^[\da-f-]{36}$/);
  assert.equal(new Headers(write.headers).get('X-Preview-CSRF'), syntheticToken);
  assert.equal(JSON.stringify(r.operator.get()).includes(syntheticToken), false);
  assert.equal(r.operator.get().stage, 'confirming');
  assert.equal(r.operator.get().notice, undefined);
  assert.equal(r.view().snapshot!.revision, 1);
  r.live(); await settled();
  assert.equal(r.operator.get().stage, 'unavailable');
  assert.equal(r.operator.get().notice?.message, operationReason.storage_unknown);
  r.live(frame(2)); await settled();
  assert.equal(r.operator.get().notice?.message, appliedLabel.pause);
  r.operator.dismiss();
  assert.equal(r.operator.get().notice, undefined);
});

test('superseded menu reads and same-cursor telemetry cannot replace a live menu or retain selections after expiry', async t => {
  const r = rig();
  const delayed = deferred();
  r.server.get = async () => delayed.promise;
  t.after(r.operator.start());
  r.server.get = async () => menu(frame(2));
  r.live(frame(2)); await settled();
  const active = r.option();
  delayed.resolve(menu(frame())); await settled();
  assert.equal(r.option(), active);
  r.live({ ...frame(2), observedAt: 101 }); await settled();
  assert.equal(r.option(), active);
  assert.equal(r.calls.length, 2);
  const next = frame(2);
  next.reviews.push({ taskId: crypto.randomUUID(), checkpointId: null, diff: null,
    verification: 'passed', approval: 'stale', approvalExpiresAt: 102, draftPrId: null });
  r.live(next); await settled();
  assert.notEqual(r.option(), active);
  assert.equal(r.calls.length, 3);
});

test('an absent CSRF binding, a mismatched menu or an unavailable choice cannot emit any write', async t => {
  const r = rig();
  r.server.get = async () => Response.json({ cursor: frame().cursor, actions: [pause] });
  t.after(r.operator.start()); await settled();
  assert.equal(r.operator.get().stage, 'unavailable');
  r.server.get = async () => menu(frame());
  r.live(frame(2)); await settled();
  assert.equal(r.operator.get().menu, undefined);
  r.server.get = async () => menu(frame(3), { ...pause, available: false, reason: 'forbidden' });
  r.live(frame(3)); await settled();
  await r.operator.send(r.option());
  assert.equal(r.operator.get().notice?.message, operationReason.forbidden);
  assert.equal(r.writes().length, 0);
});

for (const phase of ['menu', 'submit']) test('401 during ' + phase + ' drops all controls, notices and displayed data', async t => {
  const r = rig();
  const expired = async () => new Response(null, { status: 401 });
  if (phase === 'menu') r.server.get = expired;
  else r.server.submit = expired;
  t.after(r.operator.start()); await settled();
  if (phase === 'submit') await r.operator.send(r.option());
  assert.deepEqual(r.view(), { link: 'expired' });
  assert.equal(r.operator.get().stage, 'hidden');
  assert.equal(r.operator.get().menu, undefined);
  assert.equal(r.operator.get().notice, undefined);
  assert.equal(r.server.reads, 0);
});

test('a command completion arriving after suspension cannot contaminate a new authenticated view', async t => {
  const r = rig(); t.after(r.operator.start()); await settled();
  const delayed = deferred();
  r.server.submit = async () => delayed.promise;
  const sending = r.operator.send(r.option());
  r.set({ link: 'loading' });
  assert.equal(r.operator.get().stage, 'hidden');
  r.live(frame(2)); await settled();
  delayed.resolve(Response.json({ cursor: frame(2).cursor, status: 'applied', reason: null }));
  await sending;
  assert.equal(r.operator.get().notice, undefined);
  assert.equal(r.operator.get().menu?.cursor, frame(2).cursor);
  assert.equal(r.server.reads, 0);
});

test('held, rejected, stale and ambiguous results re-read once without blind retries or a success notice', async t => {
  for (const response of [
    async () => Response.json({ status: 'held', reason: 'reconciling', cursor: null }),
    async () => Response.json({ status: 'rejected', reason: 'route_denied', cursor: null }),
    async () => new Response(null, { status: 409 }),
    async () => new Response(null, { status: 503 }),
    async () => Response.json({ status: 'applied', reason: null, cursor: frame().cursor }),
    async () => { throw Error('synthetic: lost response'); },
  ]) {
    const r = rig(); t.after(r.operator.start()); await settled();
    r.server.submit = response;
    await r.operator.send(r.option());
    r.live(); await settled();
    assert.equal(r.server.reads, 1);
    assert.equal(r.writes().length, 1);
    assert.ok(['error', 'warning'].includes(r.operator.get().notice!.severity));
  }
});

test('only an available publish on the matching in-flight task asks for explicit reconciliation', () => {
  const taskId = crypto.randomUUID();
  const publish: ActionOption = { ...pause, taskId, kind: 'publish' };
  const tasks = [{ id: taskId, status: 'publishing' }] as const;
  assert.equal(controlLabel(publish, tasks), '合成Draft PRの結果を照合');
  assert.equal(controlLabel({ ...publish, taskId: crypto.randomUUID() }, tasks), '合成Draft PRを作成');
  assert.equal(controlLabel(publish, [{ id: taskId, status: 'approval_required' }]), '合成Draft PRを作成');
  assert.equal(controlLabel({ ...publish, available: false, reason: 'forbidden' }, tasks), '合成Draft PRを作成');
  assert.equal(controlLabel({ ...publish, kind: 'approve' }, tasks), 'この差分を承認');
  assert.match(operationReason.publication_unknown, /未確認.*合成Draft PRの結果を照合/);
  assert.doesNotMatch(operationReason.publication_unknown, /照合しています/);
});

test('a missing Draft receipt while publishing does not mean no Draft was created', () => {
  assert.deepEqual(draftLabels('publishing', null), { summary: '合成Draft PRの作成結果は未確認', detail: '作成結果は未確認' });
  assert.deepEqual(draftLabels('approval_required', null), { summary: '未公開', detail: '未作成' });
  assert.deepEqual(draftLabels('review', 'draft-id'), { summary: '合成Draft PR作成済み', detail: 'draft-id' });
});

test('a changed body or checkpoint cannot be approved, and verification, current approval and expiry all constrain publication', () => {
  const s = frame(), taskId = crypto.randomUUID(), checkpointId = crypto.randomUUID();
  const { head, base, digest, body } = previewDiffs[0]!;
  const diff = { head, base, digest, body, checkpointId };
  s.reviews.push({ taskId, checkpointId, diff: { base, head, digest },
    approval: 'pending', verification: 'unmeasured', approvalExpiresAt: null, draftPrId: null });
  const approve: ActionOption = { ...pause, taskId, kind: 'approve', diff };
  const publish: ActionOption = { ...approve, kind: 'publish' };
  assert.equal(blocked(s, approve), 'verification_required');
  const r = s.reviews[0]!;
  r.verification = 'passed';
  assert.equal(blocked(s, approve), null);
  assert.equal(blocked(s, { ...approve, diff: { ...diff, body: body + '!' } }), 'evidence_required');
  assert.equal(blocked(s, { ...approve, diff: { ...diff, checkpointId: crypto.randomUUID() } }), 'evidence_required');
  assert.equal(blocked(s, publish), 'approval_required');
  r.approval = 'granted'; r.approvalExpiresAt = 200;
  assert.equal(blocked(s, publish, 200), 'approval_expired');
  assert.equal(blocked(s, publish, 199), null);
  r.draftPrId = 'synthetic';
  assert.equal(blocked(s, publish, 199), 'already_complete');
});
