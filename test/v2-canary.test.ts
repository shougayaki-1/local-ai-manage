import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { ActionGrant, ActionKind, ActionOption, ActionReason } from '../src/v2/runtime-status/actions-contract.ts';
import { fixtureId } from '../src/v2/runtime-status/brief-catalog.ts';
import { canarySlots } from '../src/v2/runtime-status/canary-catalog.ts';
import { decodeActionMenu } from '../src/v2/runtime-status/decode-actions.ts';
import { Scheduler, restoreBackup } from '../src/v2/scheduler/index.ts';
import { canaryScenario } from './fixtures/runtime-canary.ts';
import { nextDetail } from '../web/v2/runtime/decisions.ts';
import { audit, query, setup } from './fixtures/scheduler.ts';

const second = fixtureId(8002);
const slot = (n: number) => canarySlots.find(s => s.ordinal === n)!;
type Faults = NonNullable<Parameters<typeof canaryScenario>[1]>;

async function canary(t: TestContext, faults: Faults = {}) {
  let now = Date.now();
  const f = await canaryScenario(() => now, faults);
  t.after(() => f.close());
  const operator: ActionGrant = { ...f.scope, capabilities: f.capabilities, authorized: () => true };
  const read = () => f.display.read(f.scope);
  const menu = () => decodeActionMenu(f.actions.menu(operator), read());
  const task = (n: number) => read().tasks.find(t => t.id === slot(n).task)!;
  const review = (n: number) => read().reviews.find(r => r.taskId === slot(n).task)!;
  function option(n: number, kind: ActionKind, issue?: string) {
    const action = menu().actions.find(o => o.projectId === slot(n).id && o.kind === kind && (!issue || o.issueId === issue));
    assert.ok(action, kind + ' ' + n);
    return action;
  }
  const request = (o: ActionOption) => ({ cursor: read().cursor, optionId: o.id, requestId: randomUUID() });
  async function run(n: number, kind: ActionKind, reason: ActionReason | null = null, issue?: string) {
    const before = read().revision;
    const res = await f.actions.execute(operator, request(option(n, kind, issue)));
    assert.equal(res.status, reason ? 'held' : 'applied', kind + ': ' + res.reason);
    assert.equal(res.reason, reason, kind);
    assert.equal(res.cursor, read().cursor);
    if (!reason) assert.ok(read().revision > before, kind);
  }
  async function stage(n: number) {
    await run(n, 'register_project');
    await run(n, 'fetch_issues');
    await run(n, 'enqueue_issue', null, slot(n).issue);
  }
  return { read, operator, menu, option, request, run, stage, task, review, ...f, advance(ms: number) { now += ms; } };
}

test('Canary: empty fenced catalog, scoped registration, immutable proposals, command replay and strict presentation', async t => {
  const f = await canary(t);
  assert.equal(f.read().tasks.length, 0);
  assert.equal(f.read().reviews.length, 0);
  assert.ok(f.read().projects.every(p => !p.issues.length && !p.repository && p.status === 'paused' && p.gate === 'idle'));
  assert.equal(f.menu().actions.length, 6);
  assert.ok(f.menu().actions.every(o => o.kind === 'register_project'));
  const raw = f.option(2, 'register_project');
  const command = f.request(raw);
  const other = f.request(f.option(18, 'register_project'));
  for (const bad of [
    { ...f.operator, capabilities: [] }, { ...f.operator, authorized: () => false },
    { ...f.operator, projects: [slot(18).id] }, { ...f.operator, accounts: [slot(18).account] },
  ]) assert.equal((await f.actions.execute(bad, command)).status, 'rejected');
  for (const changed of [
    { ...raw, attemptId: '' }, { ...raw, route: { ...raw.route, accountId: slot(18).account } },
    { ...raw, route: { ...raw.route, poolIds: [fixtureId(700)] } },
    { ...raw, route: { ...raw.route, model: 'pinned-model', effort: 'exact' } },
  ]) assert.throws(() => decodeActionMenu({ ...f.menu(), actions: [changed] }, f.read()), /invalid_preview_action/);
  const free = { ...command, repository: 'not-a-candidate' };
  assert.equal((await f.actions.execute(f.operator, free)).reason, 'invalid');
  const first = await f.actions.execute(f.operator, command);
  assert.equal(first.status, 'applied');
  assert.deepEqual(await f.actions.execute(f.operator, command), first);
  assert.equal((await f.actions.execute(f.operator, other)).reason, 'stale');
  assert.equal(f.read().projects.filter(p => p.status === 'enabled').length, 1);
  assert.deepEqual(f.metrics(), { processes: [], drafts: 0, pushes: 0 });
});

test('Canary: incomplete or mismatched issue list never enters the registry, queue or launch menu', async t => {
  const faults: Faults = {};
  const f = await canary(t, faults);
  await f.run(2, 'register_project');
  const revision = f.read().revision;
  for (const fault of ['incomplete', 'differentRepository', 'differentIssue'] as const) {
    faults[fault] = true;
    await f.run(2, 'fetch_issues', 'stale');
    assert.equal(f.read().revision, revision);
    assert.ok(f.read().projects.every(p => !p.issues.length));
    assert.ok(!f.menu().actions.some(o => o.kind === 'enqueue_issue'));
    faults[fault] = false;
  }
  await f.run(2, 'fetch_issues');
  assert.equal(f.read().projects.find(p => p.id === slot(2).id)?.issues.length, 2);
  assert.equal(f.read().tasks.length, 0);
});

test('Canary: claim precedes App Server; only explicit verified consent advances a lost Draft receipt and second Issue', async t => {
  const f = await canary(t, { loseDraftResponse: true });
  await f.stage(2);
  assert.equal(f.task(2).status, 'queued');
  assert.equal(f.metrics().processes.length, 0);
  await f.run(2, 'enqueue_issue', 'decision_pending', second);
  await f.run(2, 'set_priority');
  const launch = f.request(f.option(2, 'launch_issue'));
  const result = await f.actions.execute(f.operator, launch);
  assert.equal(result.status, 'applied');
  assert.deepEqual(await f.actions.execute(f.operator, launch), result);
  assert.deepEqual(f.metrics().processes.map(p => p.calls), [['app-server:observe', 'app-server:execute']]);
  const attempt = f.task(2).attempt!;
  assert.equal(attempt.status, 'succeeded');
  assert.equal(attempt.gateConfirmed, true);
  assert.equal(attempt.pendingReports, 0);
  assert.equal(attempt.reservation, 'released');
  assert.equal(f.review(2).verification, 'unmeasured');
  assert.equal(f.review(2).brief?.status, 'not_generated');
  await f.run(2, 'verify');
  assert.equal(f.review(2).independent?.verdict, 'accepted');
  assert.equal(f.review(2).brief?.status, 'verified');
  assert.equal(f.review(2).approval, 'pending');
  assert.ok(!f.menu().actions.some(o => o.kind === 'publish'));
  const approve = f.request(f.option(2, 'approve'));
  const observer = { ...f.operator, capabilities: f.capabilities.filter(kind => kind !== 'approve') };
  assert.equal((await f.actions.execute(observer, approve)).reason, 'forbidden');
  await f.run(2, 'hold_review');
  assert.equal((await f.actions.execute(f.operator, approve)).reason, 'stale');
  assert.equal(f.review(2).approval, 'pending');
  await f.run(2, 'release_review');
  await f.run(2, 'approve');
  assert.equal(f.metrics().drafts, 0);
  await f.run(2, 'publish', 'publication_unknown');
  assert.equal(f.metrics().drafts, 1);
  assert.equal(f.task(2).status, 'publishing');
  assert.equal(f.review(2).draftPrId, null);
  await f.run(2, 'enqueue_issue', 'decision_pending', second);
  await f.run(2, 'publish');
  assert.ok(f.review(2).draftPrId);
  assert.equal(f.metrics().drafts, 1);
  assert.equal(f.metrics().pushes, 1);
  await f.run(2, 'enqueue_issue', null, second);
  await f.run(2, 'launch_issue', null, second);
  await f.run(2, 'verify', null, second);
  assert.equal(f.metrics().processes.length, 2);
  assert.equal(new Set(f.metrics().processes.map(p => p.attempt)).size, 2);
  assert.equal(f.review(2).approval, 'granted');
  const next = f.read().reviews.find(r => r.taskId === fixtureId(8001))!;
  assert.equal(next.verification, 'passed');
  assert.equal(next.independent, undefined);
  await f.run(2, 'approve', 'review_required', second);
});

test('Canary: only the final shared unit is spent; other pool/Agent can finish and expired authorization never spawns', async t => {
  const f = await canary(t);
  for (const n of [0, 1, 18, 4]) await f.stage(n);
  await f.run(0, 'launch_issue');
  await f.run(1, 'launch_issue', 'quota_wait');
  assert.equal(f.task(1).attempt, null);
  assert.equal(f.menu().advice?.find(i => i.projectId === slot(1).id)?.human, false);
  await f.run(4, 'launch_issue', 'auth_error');
  assert.equal(f.task(4).attempt, null);
  await f.run(18, 'launch_issue');
  await f.run(18, 'verify');
  assert.equal(f.review(18).brief?.status, 'verified');
  assert.equal(f.task(18).attempt?.gateConfirmed, true);
  assert.deepEqual(f.metrics().processes.map(p => [p.repositoryId, p.calls]),
    [['101', ['app-server:observe', 'app-server:execute']], ['119', ['opencode:execute']]]);
});

test('Canary: expired after staging but before launch cannot spend a permit', async t => {
  const f = await canary(t, { revokeBeforeStart: true });
  await f.stage(2);
  await f.run(2, 'launch_issue', 'auth_error');
  assert.equal(f.task(2).waitReason, 'auth_error');
  assert.equal(f.task(2).attempt, null);
  assert.deepEqual(f.metrics().processes, []);
});

test('Canary: account revocation between consent and fake Draft cannot send a side effect', async t => {
  const faults: Faults = {};
  const f = await canary(t, faults);
  await f.stage(2);
  await f.run(2, 'launch_issue');
  await f.run(2, 'verify');
  await f.run(2, 'approve');
  faults.revokeBeforeStart = true;
  await f.run(2, 'publish', 'auth_error');
  assert.equal(f.metrics().pushes, 0);
  assert.equal(f.metrics().drafts, 0);
  await f.run(2, 'enqueue_issue', 'decision_pending', second);
});

test('Canary: independently rejected exec output supports a revision request, never approval or automatic repair', async t => {
  const f = await canary(t);
  await f.stage(7);
  await f.run(7, 'launch_issue');
  assert.deepEqual(f.metrics().processes.map(p => p.calls), [['exec:observe', 'exec:preflight', 'exec:execute']]);
  await f.run(7, 'verify');
  assert.equal(f.review(7).verification, 'failed');
  assert.equal(f.review(7).independent?.verdict, 'rejected');
  assert.equal(f.menu().advice?.[0]?.next, 'request_changes');
  await f.run(7, 'approve', 'review_required');
  await f.run(7, 'request_changes');
  assert.equal(f.review(7).disposition, 'changes_requested');
  assert.equal(f.metrics().processes.length, 1);
  assert.equal(f.metrics().pushes, 0);
});

for (const fault of ['missingBrief', 'uncheckedBrief', 'missingReview'] as const) {
  test('Canary: ' + fault + ' keeps approval and publication closed', async t => {
    const f = await canary(t, { [fault]: true });
    await f.stage(2);
    await f.run(2, 'launch_issue');
    await f.run(2, 'verify');
    assert.equal(f.review(2).verification, 'passed');
    assert.equal(f.review(2).brief?.status, fault === 'uncheckedBrief' ? 'unverified' : 'not_generated');
    await f.run(2, 'approve', 'review_required');
    assert.ok(!f.menu().actions.some(o => o.kind === 'publish'));
    assert.equal(f.metrics().drafts, 0);
  });
}

test('Canary: changed HEAD and expired consent cannot be used for publication', async t => {
  const faults: Faults = {};
  const f = await canary(t, faults);
  await f.stage(2);
  await f.run(2, 'launch_issue');
  await f.run(2, 'verify');
  faults.headChanged = true;
  await f.run(2, 'approve', 'stale');
  faults.headChanged = false;
  await f.run(2, 'approve');
  const request = f.request(f.option(2, 'publish'));
  f.advance(301_000);
  assert.equal((await f.actions.execute(f.operator, request)).status, 'rejected');
  assert.equal(f.review(2).approval, 'stale');
  assert.equal(f.metrics().pushes, 0);
});

for (const fault of ['lostAck', 'abnormalExit', 'wrongBytes'] as const) {
  test('Canary: ' + fault + ' keeps the run under reconciliation with no replacement or candidate', async t => {
    const f = await canary(t, { [fault]: true });
    await f.stage(2);
    await f.run(2, 'launch_issue', 'reconciling');
    assert.equal(f.menu().advice?.[0]?.next, 'reconcile');
    await f.run(2, 'reconcile', 'reconciling');
    assert.equal(f.task(2).attempt?.gateConfirmed, false);
    assert.equal(f.read().reviews.length, 0);
    assert.equal(f.metrics().processes.length, 1);
    assert.equal(f.metrics().processes[0]?.stopped, true);
    assert.ok(!f.menu().actions.some(a => a.kind === 'launch_issue'));
  });
}

test('Canary: absent independent exit proof withholds the artifact, late proof allows settlement exactly once', async t => {
  const faults: Faults = { holdProof: true };
  const f = await canary(t, faults);
  await f.stage(2);
  await f.run(2, 'launch_issue', 'reconciling');
  assert.equal(f.read().reviews.length, 0);
  faults.holdProof = false;
  await f.run(2, 'reconcile');
  assert.equal(f.task(2).attempt?.gateConfirmed, true);
  assert.equal(f.task(2).attempt?.pendingReports, 0);
  assert.equal(f.review(2).verification, 'unmeasured');
  assert.equal(f.metrics().processes.length, 1);
});

// The disposable GUI cannot import/export scheduler DBs. Use an isolated
// durable Scheduler with the same fake trust boundaries for recovery drills.
test('Canary recovery drill: reopened spent claim, delayed proof and coherent restore cannot grant another launch', async t => {
  const f = await setup(t);
  f.controls.proof = false;
  const first = await f.scheduler.dispatch(f.a.ticket, audit);
  assert.equal(first.kind, 'committed');
  await Promise.race([f.waitForLaunch(first.intent.attemptId).promise, first.done]);
  f.finish(f.a.plan);
  assert.equal((await first.done).kind, 'hold');
  assert.equal(f.reopen().view().activeJobs.length, 1);
  assert.equal((await f.scheduler.dispatch(f.a.ticket, audit)).kind, 'hold');
  assert.equal((await f.scheduler.recover(first.intent, audit)).kind, 'hold');
  f.controls.proof = true;
  assert.equal((await f.scheduler.recover(first.intent, audit)).kind, 'settled');
  assert.equal(f.controls.activate, 1);
  assert.equal(f.controls.spawn, 1);
  assert.equal(f.reopen().view().status, 'idle');
  await f.scheduler.setPaused(true, audit);
  const file = f.path + '.backup', output = f.path + '.restored';
  const receipt = await f.scheduler.backup(file);
  const position = await restoreBackup(file, output, receipt, f.scheduler.position());
  const clone = new Scheduler(output, position, f.policy, f.services);
  try {
    assert.deepEqual(clone.view(), f.scheduler.view());
    assert.equal((await clone.dispatch(f.a.ticket, audit)).kind, 'hold');
    assert.deepEqual(query(output, 'SELECT state FROM holds'), [{ state: 'used' }]);
    assert.deepEqual(query(output, 'SELECT confirmed FROM attempts'), [{ confirmed: 1 }]);
    assert.deepEqual(query(output, 'SELECT 1 FROM inbox WHERE NOT processed'), []);
    assert.deepEqual(query(output, 'SELECT 1 FROM deliveries WHERE NOT ack'), []);
    assert.equal(f.controls.spawn, 1);
  } finally { clone.close(); }
  await f.scheduler.setPaused(false, audit);
  await assert.rejects(restoreBackup(file, output + '.old', receipt, f.scheduler.position()), /restore_stale/);
});

// One-shot fault on the private command DB, never on a reader, verifier,
// publication outbox, other scheduler DB or process. Keep commit/reply distinct.
function interrupt(t: TestContext, when: 'before' | 'after', probe: string) {
  const original = DatabaseSync.prototype.exec;
  let fired = false;
  const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
    if (sql === 'COMMIT' && !fired && this.prepare('PRAGMA application_id').get()?.application_id === 41002
      && this.prepare(probe).get()) {
      fired = true;
      if (when === 'after') original.call(this, sql);
      throw new Error('synthetic_commit_interrupted');
    }
    return original.call(this, sql);
  });
  return () => { hook.mock.restore(); assert.ok(fired); };
}

for (const when of ['before', 'after'] as const) {
  test('Canary: registration ' + when + ' COMMIT leaves exactly one usable registration', async t => {
    const f = await canary(t);
    const restore = interrupt(t, when, "SELECT 1 FROM repositories WHERE repo='103' AND status='enabled'");
    try { await f.run(2, 'register_project', when === 'before' ? 'storage_unknown' : null); }
    finally { restore(); }
    if (when === 'before') await f.run(2, 'register_project');
    await f.run(2, 'fetch_issues');
    assert.equal(f.read().projects.filter(p => p.repository).length, 1);
    assert.equal(f.metrics().processes.length, 0);
  });

  test('Canary: artifact ' + when + ' COMMIT converges from exact prior bytes, never a new run', async t => {
    const f = await canary(t);
    await f.stage(2);
    const restore = interrupt(t, when, 'SELECT 1 FROM review_assets');
    try { await f.run(2, 'launch_issue', when === 'before' ? 'storage_unknown' : null); }
    finally { restore(); }
    if (when === 'before') {
      assert.equal(f.task(2).attempt?.gateConfirmed, true);
      const advice = f.menu().advice![0]!;
      assert.equal(advice.next, 'reconcile');
      assert.equal(advice.human, true);
      assert.equal(nextDetail(f.read(), advice).kind, 'task');
      await f.run(2, 'reconcile');
    }
    await f.run(2, 'verify');
    assert.equal(f.review(2).brief?.status, 'verified');
    assert.equal(f.review(2).approval, 'pending');
    assert.equal(f.metrics().processes.length, 1);
    assert.equal(f.metrics().drafts, 0);
  });
}

test('Canary: a lost reservation COMMIT response cannot reconstruct permission to launch or release', async t => {
  const f = await canary(t);
  await f.stage(2);
  const restore = interrupt(t, 'after', 'SELECT 1 FROM dispatches WHERE active=1');
  try { await f.run(2, 'launch_issue', 'reconciling'); }
  finally { restore(); }
  const prior = f.task(2).attempt;
  assert.equal(prior?.reservation, 'reserved');
  await f.run(2, 'reconcile', 'reconciling');
  assert.deepEqual(f.task(2).attempt, prior);
  assert.equal(f.metrics().processes.length, 0);
  assert.ok(!f.menu().actions.some(o => o.kind === 'launch_issue'));
  await f.stage(18);
  await f.run(18, 'launch_issue');
  assert.deepEqual(f.metrics().processes.map(p => p.repositoryId), ['119']);
  assert.deepEqual(f.task(2).attempt, prior);
});
