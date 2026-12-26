import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { issueAdvice } from '../src/v2/runtime-status/issue-advice.ts';
import { reviewFile } from '../src/v2/runtime-status/review-files.ts';
import { controlScenario } from './fixtures/runtime-controls.ts';

async function setup(t: TestContext) {
  const f = await controlScenario(Date.now, {}, { workbench: true });
  t.after(f.close);
  const grant = { ...f.scope, capabilities: f.capabilities, authorized: () => true };
  function read(index: number) {
    const s = f.display.read(f.scope);
    const menu = f.actions.menu(grant)!;
    const task = s.tasks.find(t => t.projectId === f.scope.projects[index])!;
    const review = s.reviews.find(r => r.taskId === task.id)!;
    const options = menu.actions.filter(o => o.taskId === task.id && o.diff);
    const check = (clock = Date.now) => reviewFile(s, menu, task.id, clock);
    return { s, menu, task, review, options, check };
  }
  async function apply(index: number, kind: 'verify' | 'approve') {
    const { menu, options } = read(index);
    const optionId = options.find(o => o.kind === kind && o.available)!.id;
    const result = await f.actions.execute(grant, { cursor: menu.cursor, optionId, requestId: randomUUID() });
    assert.equal(result.status, 'applied');
  }
  return { read, apply, noAccess: () => f.actions.menu({ ...grant, capabilities: [] }) };
}

test('saved one-line artifacts bind the actual copy verdict to the current review and approval', async t => {
  const { read, apply } = await setup(t);
  assert.equal(await read(2).check(), null);
  await apply(2, 'verify');
  for (const [index, name, before, after, wanted] of [
    [2, 'title.txt', 'メモ', 'メモ一覧', 'メモ一覧'],
    [7, 'link.txt', 'もどる', '戻るる', '戻る'],
    [18, 'action.txt', '決定', '保存', '保存'],
  ] as const) {
    const result = await read(index).check();
    assert.ok(result, name);
    assert.deepEqual([result.name, result.before, result.after, result.wanted], [name, before, after, wanted]);
    assert.equal(result.verification, index === 7 ? 'failed' : 'passed');
    assert.equal(result.approval, index === 7 ? 'unmeasured' : 'pending');
    assert.doesNotMatch(JSON.stringify(result), /diff --git|https?:|<|checkpointId/);
  }
  const old = read(18);
  await apply(18, 'approve');
  const granted = read(18);
  assert.equal(await reviewFile(granted.s, old.menu, old.task.id), null);
  assert.equal((await granted.check())?.approval, 'granted');
  let first = true;
  assert.equal(await granted.check(() => {
    if (first) { first = false; return granted.s.observedAt; }
    return granted.review.approvalExpiresAt!;
  }), null);
});

test('unbound, mixed, stale or untrusted review data produces no file view', async t => {
  const { read } = await setup(t);
  for (const field of ['body', 'digest', 'account', 'project', 'checkpoint', 'grant', 'duplicate', 'advice', 'scope', 'expiry']) {
    const { s, menu, task, review, options, check } = read(18);
    const other = read(7).task;
    switch (field) {
      case 'body': options.at(-1)!.diff!.body += '<img>'; break;
      case 'digest': review.diff!.digest = 'sha256:' + '0'.repeat(64); break;
      case 'account': task.attempt!.effectiveRoute!.accountId = other.attempt!.route.accountId; break;
      case 'project': task.projectId = other.projectId; break;
      case 'checkpoint': review.checkpointId = other.checkpointId; break;
      case 'grant': review.approval = 'granted'; review.approvalExpiresAt = review.independent!.validUntil; break;
      case 'duplicate': s.reviews.push(review); break;
      case 'advice': menu.advice = []; break;
      case 'scope': s.readOnly = true; break;
      case 'expiry': assert.equal(await check(() => review.independent!.validUntil), null); continue;
    }
    assert.equal(await check(), null, field);
  }
});

test('a mismatched execution route cannot inherit another route’s verified file', async t => {
  const { read } = await setup(t);
  for (const field of ['model', 'pool', 'issue', 'profile', 'gate', 'cancelled']) {
    const { task, s, check } = read(18);
    const a = task.attempt!;
    const issue = s.projects.find(p => p.id === task.projectId)!.issues.find(i => i.id === task.issueId)!;
    switch (field) {
      case 'model': a.effectiveRoute!.model = 'other-model'; break;
      case 'pool': a.effectiveRoute!.poolIds = []; break;
      case 'issue': issue.route = null; break;
      case 'profile': s.accounts.find(x => x.id === a.route.accountId)!.routes = []; break;
      case 'gate': a.gateConfirmed = false; break;
      case 'cancelled': task.stopReason = 'interrupted'; break;
    }
    assert.equal(await check(), null, field);
  }
});

test('forbidden options and withdrawn grants during digest checks suppress the file', async t => {
  const { read, noAccess } = await setup(t);
  const denied = read(7);
  assert.equal(await reviewFile(denied.s, noAccess(), denied.task.id), null);
  for (const option of denied.options) if (!option.available) option.reason = 'forbidden';
  denied.menu.actions = denied.menu.actions.filter(o => !denied.options.includes(o) || !o.available);
  denied.menu.advice = issueAdvice(denied.s, denied.menu.actions);
  assert.equal(await denied.check(), null);
  for (const key of ['menu', 'approval', 'scope']) {
    const f = read(18);
    const pending = f.check();
    if (key === 'menu') f.menu.actions = [];
    if (key === 'approval') f.review.approval = 'revoked';
    if (key === 'scope') f.s.readOnly = true;
    assert.equal(await pending, null, key);
  }
});
