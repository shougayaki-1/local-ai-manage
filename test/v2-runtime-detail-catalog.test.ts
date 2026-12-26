import { Scheduler } from '../src/v2/scheduler/index.ts';
import { audit, syntheticSources } from './fixtures/scheduler.ts';
import { id } from './fixtures/owned.ts';
import { randomUUID } from 'node:crypto';
import { canaryScenario } from './fixtures/runtime-canary.ts';
import { canarySlots } from '../src/v2/runtime-status/canary-catalog.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SchedulerDatabase } from '../src/v2/sqlite/database.ts';
import { projectDetail } from '../src/v2/runtime-status/detail-catalog.ts';
import { decodeDetail, detailRequest, summaries } from '../src/v2/runtime-status/detail-contract.ts';
import { scenario } from './fixtures/runtime-status.ts';

test('synthetic status detail is bound to the committed attempt and reveals only fixed summaries', async t => {
  const spy = t.mock.method(SchedulerDatabase.prototype, 'reader');
  const f = await scenario(() => 1000);
  t.after(f.close);
  const db = spy.mock.calls[0]!.result!;
  const frame = f.display.read(f.scope);
  for (const task of frame.tasks.filter(t => t.attempt?.session)) {
    const request = detailRequest(frame, task.id);
    const result = projectDetail(db, frame, f.scope, request);
    assert.deepEqual(decodeDetail(result, request, frame), result);
    assert.doesNotMatch(JSON.stringify(result), /not-for-display|private-session|messageRef|diagnosticRef|nativeId/);
  }
});

test('detail cannot cross an account, project, session, attempt or checkpoint', async t => {
  const spy = t.mock.method(SchedulerDatabase.prototype, 'reader');
  const f = await scenario(() => 1000);
  t.after(f.close);
  const db = spy.mock.calls[0]!.result!;
  const frame = f.display.read(f.scope);
  const task = frame.tasks.find(t => t.checkpointId)!;
  const r = detailRequest(frame, task.id);
  const read = (input = r) => projectDetail(db, frame, f.scope, input);
  for (const k of ['projectId', 'taskId', 'sessionId', 'accountId', 'attemptId', 'checkpointId']) {
    assert.throws(() => read({ ...r, [k]: randomUUID() }), /detail_unavailable/);
  }
  for (const scope of [{ projects: [], accounts: f.scope.accounts }, { projects: f.scope.projects, accounts: [] }])
    assert.throws(() => projectDetail(db, frame, scope, r), /detail_unavailable/);
  assert.throws(() => read({ ...r, digest: 'sha256:' + 'a'.repeat(64) }), /detail_unavailable/);
  const result = read();
  const event = result.events[0]!;
  for (const changed of [
    { ...event, summary: 'private' }, { ...event, messageRef: 'raw' }, { ...event, kind: 'reasoning' },
    { ...event, occurredAt: 1001 }, { ...event, sequence: 0 }, { ...event, kind: 'progress' },
  ]) assert.throws(() => decodeDetail({ ...result, events: [changed, ...result.events.slice(1)] }, r, frame));
  for (const patch of [{ omitted: 1 }, { conversation: 'raw' }, { events: [] },
    { verification: { ...result.verification, evidenceRef: 'diagnostic' } }, { sessionId: randomUUID() },
    { verification: { ...result.verification, summary: 'secret' } }])
    assert.throws(() => decodeDetail({ ...result, ...patch }, r, frame));
  frame.reviews.find(row => row.taskId === task.id)!.diff!.head = 'wrong';
  assert.throws(() => read(), /detail_unavailable/);
});

test('canary binds the stored verification to the sealed diff and discards stale frames', async t => {
  const spy = t.mock.method(SchedulerDatabase.prototype, 'reader');
  const f = await canaryScenario();
  t.after(f.close);
  const db = spy.mock.calls[0]!.result!;
  const grant = { ...f.scope, capabilities: f.capabilities, authorized: () => true };
  const read = () => f.display.read(f.scope);
  for (const ordinal of [2, 7, 18]) {
    const slot = canarySlots.find(s => s.ordinal === ordinal)!;
    async function act(kind: string) {
      const o = f.actions.menu(grant).actions.find(a => a.kind === kind && a.projectId === slot.id
        && (kind !== 'enqueue_issue' || a.issueId === slot.issue))!;
      const result = await f.actions.execute(grant, { cursor: read().cursor, optionId: o.id, requestId: randomUUID() });
      assert.equal(result.status, 'applied');
    }
    for (const kind of ['register_project', 'fetch_issues', 'enqueue_issue', 'launch_issue']) await act(kind);
    const prior = read();
    const request = detailRequest(prior, slot.task);
    assert.equal(projectDetail(db, prior, f.scope, request).verification.status, 'unmeasured');
    await act('verify');
    assert.throws(() => projectDetail(db, prior, f.scope, request), /detail_unavailable/);
    const frame = read();
    const result = projectDetail(db, frame, f.scope, detailRequest(frame, slot.task));
    assert.equal(result.verification.status, ordinal === 7 ? 'failed' : 'passed');
    assert.equal(result.events.at(-1)!.kind, 'complete');
    if (ordinal === 18) assert.equal(result.events.find(event => event.kind === 'progress')?.summary, summaries.progress.open);
    assert.doesNotMatch(JSON.stringify(result), /evidenceRef|messageRef|diagnosticRef|nativeId|copy-check|canary-opencode|fixture:opencode/);
  }
});

test('detail extends the header suffix, retaining quota status and a structured failure without diagnostics', async t => {
  const spy = t.mock.method(SchedulerDatabase.prototype, 'reader');
  const f = await syntheticSources({});
  const { a, services, policy, controls, accounts } = f;
  const { plan, task } = a;
  const fixture = Scheduler.synthetic(policy, services, [{ project: a.project, spec: plan, title: null, alias: null,
    initialTask: task, account: accounts.snapshot(a.profileId), runtime: a.runtime }]);
  t.after(fixture.close);
  const db = spy.mock.calls[0]!.result!;
  const { scheduler, display } = fixture;
  const scope = { projects: [task.projectId], accounts: [a.account.id] };
  for (const observation of a.samples) scheduler.observe({ observation, remaining: 2, source: 'official' });
  await scheduler.control(a.repo, 'resume', audit);
  await scheduler.setPaused(false, audit);
  const header = { version: 1 as const, occurredAt: 100, attemptId: plan.attemptId };
  controls.progress = [
    { ...header, sequence: 1, kind: 'session', session: { id: id<'session'>(9901), taskId: task.id,
      nativeId: 'secret-native', revision: 1, createdBy: plan.attemptId, route: plan.route, worktree: plan.worktree,
      namespace: plan.sessionNamespace, status: 'active' } },
    ...Array.from({ length: 32 }, (_, i) => ({ ...header, sequence: i + 2, kind: 'progress' as const,
      messageRef: i === 2 ? 'canary-opencode' : 'internal-reasoning/secret-example' })),
    { ...header, sequence: 34, kind: 'quota', observation: { ...a.samples[0]!, sequence: 2, observedAt: 100 } },
  ];
  const job = await scheduler.dispatch(a.ticket, audit);
  assert.equal(job.kind, 'committed');
  assert.equal(await Promise.race([f.waitForLaunch(plan.attemptId).promise, job.done]), undefined);
  f.finish(plan, { kind: 'failed', error: { kind: 'auth_error', evidence: 'structured', diagnosticRef: 'secret-ref' } });
  if ((await job.done).kind === 'hold') await scheduler.recover(job.intent, audit);
  const frame = display.read(scope);
  const r = detailRequest(frame, task.id);
  const result = projectDetail(db, frame, scope, r);
  assert.equal(result.events.length, 32);
  assert.equal(result.omitted, 3);
  assert.equal(result.events[0]!.sequence, 4);
  assert.equal(result.events[0]!.summary, summaries.progress.omitted);
  assert.match(result.events.at(-2)!.summary, /観測時点で利用枠あり/);
  assert.match(result.events.at(-1)!.summary, /認証エラー/);
  assert.doesNotMatch(JSON.stringify(result), /internal|secret|reasoning|diagnostic|nativeId/);
});

test('a fixed summary from another outcome is still wrong at the same cursor', async t => {
  const spy = t.mock.method(SchedulerDatabase.prototype, 'reader');
  const f = await scenario(() => 1000);
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const task = frame.tasks.find(row => row.checkpointId)!;
  const r = detailRequest(frame, task.id);
  const result = projectDetail(spy.mock.calls[0]!.result!, frame, f.scope, r);
  const last = result.events.at(-1)!;
  assert.equal(last.summary, summaries.complete.candidate);
  last.summary = summaries.complete.auth_error;
  assert.throws(() => decodeDetail(result, r, frame), /detail_unavailable/);
});

test('an omitted header preserves totals while explicit conflicting history disables detail', async t => {
  const spy = t.mock.method(SchedulerDatabase.prototype, 'reader');
  const f = await scenario(() => 1000);
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const task = frame.tasks.find(row => row.status === 'running')!;
  const session = task.attempt!.session!;
  const r = detailRequest(frame, task.id);
  const result = projectDetail(spy.mock.calls[0]!.result!, frame, f.scope, r);
  delete session.history;
  assert.deepEqual(decodeDetail(result, r, frame), result);
  const last = result.events.at(-1)!;
  assert.equal(last.kind, 'progress');
  last.kind = 'quota';
  last.summary = summaries.quota.available;
  assert.throws(() => decodeDetail(result, r, frame), /detail_unavailable/);
  session.history = null;
  assert.throws(() => detailRequest(frame, task.id), /detail_unavailable/);
});

test('history details expose a closed check target only on matching review evidence', async t => {
  const { controlScenario } = await import('./fixtures/runtime-controls.ts');
  const f = await controlScenario(Date.now, {}, { workbench: true });
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const targets = [];
  for (const review of frame.reviews) {
    const request = detailRequest(frame, review.taskId);
    const view = decodeDetail(f.display.detail(f.scope, request), request, frame);
    const { verification } = view;
    targets.push([verification.status, verification.copyTarget]);
    assert.equal(verification.log, 'unavailable');
    assert.doesNotMatch(JSON.stringify(view), /evidenceRef|synthetic-copy-check|diff --git|戻る|保存ボタン/);
    for (const copyTarget of ['private', verification.copyTarget === 'action' ? 'link' : 'action'])
      assert.throws(() => decodeDetail({ ...view, verification: { ...verification, copyTarget } }, request, frame));
    if (verification.copyTarget) {
      assert.throws(() => decodeDetail(view, request, { ...frame, readOnly: true }));
      const stripped = structuredClone(frame);
      delete stripped.reviews.find(r => r.taskId === review.taskId)!.brief;
      assert.throws(() => decodeDetail(view, request, stripped));
      assert.throws(() => decodeDetail(view, request, { ...frame, observedAt: review.independent!.validUntil }));
    }
  }
  assert.deepEqual(targets, [['unmeasured', undefined], ['failed', 'link'], ['passed', 'action']]);
});
