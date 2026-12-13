import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { ActionKind, ActionMenu, ActionOption, ActionRequest, Priority } from '../src/v2/runtime-status/actions-contract.ts';
import { previewDiffs } from '../src/v2/runtime-status/actions-contract.ts';
import { issueAdvice } from '../src/v2/runtime-status/issue-advice.ts';
import type { RuntimeSnapshot } from '../src/v2/runtime-status/contract.ts';
import { binding, bulkKind, choiceKey, planBatch, preflight } from '../web/v2/runtime/batch.ts';
import { inboxRows, reviewPath } from '../web/v2/runtime/decisions.ts';
import type { View } from '../web/v2/runtime/feed.ts';
import { createOperations } from '../web/v2/runtime/operations.ts';
import { blocked } from '../web/v2/runtime/validate-operations.ts';

const id = (i: number) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const hash = (i: number) => String(i).padStart(64, '0');
const cursor = (revision: number) => [id(0), revision, hash(revision)].join(':');
const route = { agentId: id(500), accountId: id(501), providerId: id(502), model: 'pinned-model', effort: 'exact', poolIds: [id(503)] };
const priorities: Priority[] = [2, 1, 2, 3];
function fixture(revision = 1): RuntimeSnapshot {
  return { schemaVersion: 1, source: 'synthetic', generation: id(0), readOnly: false,
    revision, cursor: cursor(revision), observedAt: 100, paused: false, quota: [], agents: [], accounts: [], reviews: [],
    projects: priorities.map((priority, i) => ({ id: id(i + 1), repositoryId: String(i + 101), repository: 'example/repo' + i,
      policyRevision: 1, status: 'enabled', gate: 'idle', issues: [{ id: id(i + 10), number: i + 1, title: 'Issue ' + (i + 1),
        plan: { priority, routeSource: 'project' }, waitReason: null, retryAt: null, route: structuredClone(route) }] })),
    tasks: priorities.map((_, i) => ({ id: id(i + 20), issueId: id(i + 10), projectId: id(i + 1), status: 'queued',
      checkpointId: null, attempt: null, waitReason: null, stopReason: null, recovery: 'none', revision: 1,
      telemetry: { freshness: 'unknown', validUntil: null, observedAt: null, heartbeatAt: null } })) };
}
function menuFor(s: RuntimeSnapshot): ActionMenu {
  const actions = s.tasks.map((t, i): ActionOption => ({
    id: hash(s.revision * 10 + i), kind: 'queue', projectId: t.projectId, issueId: t.issueId, taskId: t.id,
    available: i !== 3, reason: i === 3 ? 'quota_wait' : null, attemptId: null, route: null, diff: null,
  }));
  return { cursor: s.cursor, actions, advice: issueAdvice(s, actions) };
}
const targets = priorities.map((_, i) => ({ id: id(i + 10), label: 'Issue ' + (i + 1) }));
const prepare = (s: RuntimeSnapshot, menu: ActionMenu) => preflight(s, menu, targets, choiceKey(menu.actions[0]!));

test('Inbox is an authenticated decision list, not a queue, passive reconciliation or automatic quota wait', () => {
  const s = fixture();
  s.tasks[0]!.waitReason = 'quota_wait';
  s.tasks[1]!.waitReason = 'auth_error';
  s.tasks[2]!.recovery = 'reconciling';
  s.tasks[3]!.waitReason = 'occupied';
  const menu = menuFor(s);
  assert.deepEqual(inboxRows(s, menu).map(x => x.advice.next), ['auth_error']);
  assert.deepEqual(inboxRows(s, { ...menu, cursor: cursor(9) }), []);
  assert.deepEqual(inboxRows({ ...s, readOnly: true }, menu), []);
  assert.deepEqual(inboxRows(s, { cursor: s.cursor, actions: menu.actions }), []);
});

test('bulk plan excludes approval, publication, recovery, duplicated, forged and mixed command paths', () => {
  const s = fixture(), menu = menuFor(s);
  const rows = prepare(s, menu);
  for (const kind of ['approve', 'publish', 'handoff', 'native_resume', 'verify', 'reconcile'] as ActionKind[]) {
    const o = { ...menu.actions[0]!, kind };
    assert.equal(bulkKind(o), undefined);
    assert.equal(planBatch(s, { ...menu, actions: [o] }, [{ ...rows[0]!, option: o }]), null);
  }
  assert.equal(planBatch(s, menu, [rows[0]!, rows[0]!]), null);
  assert.equal(planBatch(s, menu, [{ ...rows[0]!, option: { ...rows[0]!.option! } }]), null);
  assert.equal(planBatch(s, menu, [{ ...rows[3]!, reason: null }]), null);
  assert.equal(planBatch(s, menu, [rows[0]!, { ...rows[1]!, option: { ...rows[1]!.option!, kind: 'disable' } }]), null);
  assert.deepEqual(planBatch(s, menu, rows)?.rows.map(x => x.label), ['Issue 2', 'Issue 1', 'Issue 3', 'Issue 4']);
});

test('an exact route, work item, policy, attempt and priority bind a batch; equal display labels are insufficient', () => {
  const s = fixture(), menu = menuFor(s);
  const option: ActionOption = { ...menu.actions[0]!, kind: 'select_issue_route', route, taskId: null };
  for (const changed of [{ ...route, agentId: id(99) }, { ...route, accountId: id(99) }, { ...route, poolIds: [id(99)] }]) {
    assert.notEqual(choiceKey(option), choiceKey({ ...option, route: changed }));
  }
  const queue = menu.actions[0]!;
  const original = binding(s, menu, queue);
  for (const mutate of [
    (x: RuntimeSnapshot) => { x.projects[0]!.policyRevision = 3; },
    (x: RuntimeSnapshot) => { x.projects[0]!.issues[0]!.route!.accountId = id(99); },
    (x: RuntimeSnapshot) => { x.projects[0]!.issues[0]!.plan!.priority = 3; },
    (x: RuntimeSnapshot) => { x.tasks[0]!.revision++; },
    (x: RuntimeSnapshot) => { x.paused = true; },
  ]) {
    const next = structuredClone(s); mutate(next);
    assert.notEqual(binding(next, menuFor(next), queue), original);
  }
  assert.notEqual(binding(s, menu, { ...queue, attemptId: id(88) }), original);
});

test('a synthetic review is separately bound: unreviewed, changed, revoked or expired evidence never enables approval', () => {
  const s = fixture(), task = s.tasks[0]!, checkpointId = id(80);
  const { base, head, digest, body } = previewDiffs[0];
  const diff = { base, head, digest };
  const validUntil = Date.now() + 60000;
  s.reviews = [{ taskId: task.id, checkpointId, diff, verification: 'passed', approval: 'pending', approvalExpiresAt: null,
    draftPrId: null, independent: { source: 'synthetic-independent-v1', verdict: 'accepted', checkpointId, ...diff,
      verificationId: hash(23), validUntil } }];
  const command: ActionOption = { ...menuFor(s).actions[0]!, kind: 'approve', attemptId: id(60), diff: { ...diff, body, checkpointId } };
  const advice = { ...menuFor(s).advice![0]!, optionId: command.id, next: 'approve' as const, human: true,
    independent: s.reviews[0]!.independent! };
  const menu = { actions: [command], cursor: s.cursor, advice: [advice] };
  assert.equal(blocked(s, command, 100, menu), null);
  assert.equal(blocked(s, command, validUntil, menu), 'review_required');
  for (const independent of [null, { ...advice.independent, head: hash(99) }, { ...advice.independent, checkpointId: id(99) },
    { ...advice.independent, verdict: 'rejected' as const }]) {
    assert.equal(blocked(s, command, 100, { ...menu, advice: [{ ...advice, independent }] }), 'review_required');
  }
  assert.equal(blocked(s, command, 100, { ...menu, advice: [{ ...advice, optionId: null }] }), 'review_required');
  const steps = reviewPath(s, menu, s.reviews[0]!, false);
  assert.deepEqual(steps.map(v => v.name), ['差分', '検証', '独立レビュー', '承認', '合成Draft PR', 'マージ承認']);
  assert.equal(steps.at(-1)?.tone, 'blocked');
  assert.equal(steps[3]?.text, '確認待ち');
  assert.equal(reviewPath(s, menu, s.reviews[0]!, true)[3]?.text, '承認可能');
});

type Fault = 'none' | 'held' | 'lost' | 'other-writer' | 'route-changed' | 'expired' | 'stop';
async function rig(fault: Fault) {
  let committed = fixture(), view: View = { link: 'live', snapshot: committed };
  const writes: ActionRequest[] = [], listeners = new Set<() => void>();
  function observe(value: View) { view = value; for (const listener of listeners) listener(); }
  let reads = 0;
  const operator = createOperations({
    get: () => view,
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    expire() { observe({ link: 'expired' }); },
    async refresh() {
      observe({ ...view, link: 'refreshing' });
      await tick();
      reads++;
      observe({ link: 'live', snapshot: committed });
    },
  }, async (_, options) => {
    const menu = menuFor(committed);
    if (options.method !== 'POST') {
      await tick();
      return Response.json(menu, { headers: { 'X-Preview-CSRF': 'x'.repeat(43) } });
    }
    const request = JSON.parse(String(options.body)) as ActionRequest;
    assert.equal(reads, writes.length, 'must observe a fresh frame between each item');
    assert.equal(request.cursor, menu.cursor);
    assert.ok(menu.actions.some(o => o.id === request.optionId));
    writes.push(request);
    if (fault === 'expired' && writes.length === 2) return new Response(null, { status: 401 });
    if (fault === 'held' && writes.length === 2) return Response.json({ status: 'held', cursor: committed.cursor, reason: 'quota_wait' });
    committed = fixture(committed.revision + 1);
    const receipt = committed.cursor;
    if (fault === 'other-writer' && writes.length === 1) committed = fixture(committed.revision + 1);
    if (fault === 'route-changed' && writes.length === 1) committed.projects[0]!.issues[0]!.route!.agentId = id(120);
    if (fault === 'lost' && writes.length === 2) throw Error('response lost after commit');
    return Response.json({ status: 'applied', reason: null, cursor: receipt });
  });
  const close = operator.start();
  await tick();
  const requested = prepare(committed, operator.get().menu!);
  const run = operator.sendBatch(requested);
  await operator.sendBatch(requested);
  await operator.send(requested[0]!.option!);
  if (fault === 'stop') operator.stopBatch();
  await run;
  const result = operator.get();
  await operator.sendBatch(requested);
  assert.equal(new Set(writes.map(w => w.requestId)).size, writes.length);
  close();
  return { result, writes, reads };
}

for (const [fault, states] of [
  ['none', ['applied', 'applied', 'applied', 'skipped']],
  ['held', ['applied', 'held', 'applied', 'skipped']],
  ['lost', ['applied', 'unknown', 'stopped', 'skipped']],
  ['other-writer', ['unknown', 'stopped', 'stopped', 'skipped']],
  ['route-changed', ['applied', 'skipped', 'stopped', 'skipped']],
  ['stop', ['applied', 'stopped', 'stopped', 'skipped']],
] as const) test('serial batch: ' + fault, async () => {
  const { result, writes, reads } = await rig(fault);
  assert.equal(result.batch?.running, false);
  assert.deepEqual(result.batch?.results.map(item => item.state), states);
  assert.equal(writes.length, states.filter(v => v === 'applied' || v === 'held' || v === 'unknown').length);
  assert.equal(writes[0]?.optionId, hash(11));
  assert.equal(reads, writes.length);
});

test('401 on the second request purges the previous result and never posts the next entry', async () => {
  const { result, writes } = await rig('expired');
  assert.equal(result.stage, 'hidden');
  assert.equal(result.batch, undefined);
  assert.equal(result.menu, undefined);
  assert.equal(writes.length, 2);
});
