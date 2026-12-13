import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { ActionGrant, ActionKind, ActionMenu, ActionOption } from '../src/v2/runtime-status/actions-contract.ts';
import { decodeSnapshot } from '../src/v2/runtime-status/decode.ts';
import { decodeActionMenu } from '../src/v2/runtime-status/decode-actions.ts';
import { FixtureLedger } from '../src/v2/runtime-status/fixture-ledger.ts';
import { Scheduler } from '../src/v2/scheduler/index.ts';
import type { DemoFaults } from './fixtures/control-review.ts';
import { controlScenario } from './fixtures/runtime-controls.ts';

async function bench(t: TestContext, faults: DemoFaults = {}) {
  let now = 1_740_000_000_000;
  const fixture = await controlScenario(() => now, faults, { workbench: true });
  t.after(fixture.close);
  const grant: ActionGrant = { ...fixture.scope, capabilities: fixture.capabilities, authorized: () => true };
  const frame = () => fixture.display.read(fixture.scope);
  const menu = (g = grant) => decodeActionMenu(fixture.actions.menu(g), fixture.display.read({ projects: g.projects, accounts: g.accounts }));
  const key = (i: number) => fixture.scope.projects[i]!;
  const task = (i: number) => frame().tasks.find(t => t.projectId === key(i))!;
  const advice = (i: number, m: ActionMenu = menu()) => m.advice!.find(a => a.projectId === key(i))!;
  const option = (i: number, kind: ActionKind, select: (o: ActionOption) => boolean = () => true) => {
    const { actions, cursor } = menu();
    const offered = actions.filter(o => o.projectId === key(i) && o.kind === kind && select(o));
    const selected = offered.find(o => o.available) ?? offered[0];
    assert.ok(selected, i + ':' + kind);
    return { selected, command: { cursor, optionId: selected.id, requestId: randomUUID() } };
  };
  const execute = (i: number, kind: ActionKind, select?: (o: ActionOption) => boolean) =>
    fixture.actions.execute(grant, option(i, kind, select).command);
  async function apply(i: number, kind: ActionKind, select?: (o: ActionOption) => boolean) {
    const result = await execute(i, kind, select);
    assert.equal(result.status, 'applied', kind + ':' + result.reason);
    assert.equal(frame().cursor, result.cursor);
  }
  return { ...fixture, grant, frame, menu, task, advice, option, apply, execute, key,
    move(to: number) { now = to; } };
}

test('only actionable decisions and expired auth enter the Inbox; narrowed grants do not become advice', async t => {
  const f = await bench(t);
  const m = f.menu();
  assert.deepEqual(m.advice!.filter(r => r.human).map(r => r.next),
    ['verify', 'auth_error', 'reconcile', 'handoff', 'approve']);
  assert.equal(f.advice(1, m).next, 'quota_wait');
  assert.equal(f.advice(1, m).human, false);
  assert.equal(f.advice(0, m).next, 'progress');
  assert.equal(f.advice(6, m).next, 'resume_project');
  assert.equal(f.advice(4, m).optionId, null);
  assert.equal(f.advice(7, m).independent?.verdict, 'rejected');
  assert.equal(f.advice(18, m).independent?.source, 'synthetic-independent-v1');
  for (const row of m.advice!) if (row.optionId) {
    const option = m.actions.find(o => o.id === row.optionId)!;
    assert.equal(option.available, true);
    assert.equal(option.projectId, row.projectId);
    if (option.taskId) assert.equal(option.taskId, row.taskId);
  }
  const limited: ActionGrant = { ...f.grant, projects: [f.key(5), f.key(18)], capabilities: ['pause'] };
  const scoped = f.menu(limited);
  assert.equal(scoped.advice?.length, 2);
  assert.ok(scoped.advice!.every(r => !r.human && !r.independent && !r.optionId));
  assert.equal((await f.actions.execute(limited, f.option(18, 'approve').command)).reason, 'forbidden');
  assert.doesNotMatch(JSON.stringify(f.display.publicStatus()), /advice|priority|independent|projectId|head/);
});

test('advice is exact about identity, current proof, next option and the human flag, never a client command', async t => {
  const f = await bench(t);
  const frame = f.frame();
  const m = f.menu();
  assert.throws(() => decodeActionMenu({ cursor: m.cursor, actions: m.actions }, frame));
  const action = f.option(18, 'approve').command;
  for (const change of [
    { optionId: f.advice(7, m).optionId }, { taskId: f.advice(7, m).taskId }, { next: 'publish' }, { human: false },
    { independent: null }, { independent: { ...f.advice(18, m).independent, verificationId: '0'.repeat(64) } },
  ]) {
    const changed = structuredClone(m);
    Object.assign(f.advice(18, changed), change);
    assert.throws(() => decodeActionMenu(changed, frame));
  }
  const shifted = structuredClone(frame);
  shifted.reviews.find(r => r.independent?.verdict === 'accepted')!.independent!.head = '0'.repeat(64);
  assert.throws(() => decodeSnapshot(shifted));
  const extra = { ...action, advice: f.advice(18, m), priority: 1 };
  assert.equal((await f.actions.execute(f.grant, extra)).reason, 'invalid');
  assert.deepEqual(f.frame(), frame);
});

test('a real cancellation passes through automatic settlement without prompting the operator', async t => {
  const f = await bench(t);
  const observations = new Set<string>();
  const original = DatabaseSync.prototype.exec;
  const writers = new WeakSet<DatabaseSync>();
  const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
    const result = original.call(this, sql);
    if (sql === 'BEGIN IMMEDIATE' && this.prepare('PRAGMA application_id').get()?.application_id === 41002) writers.add(this);
    if (sql === 'COMMIT' && writers.delete(this)) {
      const task = f.task(3);
      if (task.recovery === 'reconciling') {
        const row = f.advice(3);
        observations.add(JSON.stringify([task.attempt?.gateConfirmed, row.next, row.human, row.optionId]));
      }
    }
    return result;
  });
  try { await f.apply(3, 'cancel'); } finally { hook.mock.restore(); }
  assert.deepEqual([...observations], ['[false,"waiting",false,null]', '[true,"waiting",false,null]']);
  assert.equal(f.advice(3).next, 'native_resume');
  assert.equal(f.advice(5).next, 'reconcile');
  await f.apply(7, 'handoff');
  await f.apply(7, 'cancel');
  assert.equal(f.advice(7).next, 'blocked');
  assert.equal(f.advice(7).human, true);
});

test('ten defaults reach ten Scheduler tickets; one override and priority survive unrelated updates', async t => {
  const f = await bench(t);
  const initial = f.menu();
  const queued = initial.advice!.filter(r => r.next === 'queue');
  assert.equal(queued.length, 10);
  const start = f.metrics().spawns;
  const stale = f.option(9, 'queue').command;
  await f.apply(8, 'set_priority', o => o.priority === 1);
  await f.apply(8, 'select_issue_route', o => o.route?.model === 'synthetic-pro');
  await f.apply(9, 'select_project_route', o => o.route?.model === 'synthetic-pro');
  await f.apply(10, 'set_priority', o => o.priority === 3);
  assert.equal((await f.actions.execute(f.grant, stale)).reason, 'stale');
  assert.equal(f.advice(8).routeSource, 'issue');
  assert.equal(f.advice(9).routeSource, 'project');
  assert.equal(f.metrics().spawns, start);
  const calls = t.mock.method(Scheduler.prototype, 'dispatch');
  for (let i = 8; i < 18; i++) {
    const { selected, command } = f.option(i, 'queue');
    assert.equal(selected.id, f.advice(i).optionId);
    const result = await f.actions.execute(f.grant, command);
    assert.equal(result.status, 'applied');
    assert.deepEqual(await f.actions.execute(f.grant, command), result);
    assert.equal(result.cursor, f.frame().cursor);
    assert.equal(f.task(i).attempt?.effectiveRoute?.accountId, f.scope.accounts[i <= 9 ? 7 : 6]);
    assert.equal(f.task(i).attempt?.status, 'running');
    assert.equal(f.advice(i).next, 'progress');
  }
  assert.deepEqual(calls.mock.calls.map(c => c.arguments[0].priority), [1, 2, 3, 2, 2, 2, 2, 2, 2, 2]);
  assert.equal(f.metrics().spawns, start + 10);
  assert.equal(f.task(1).attempt, null);
  assert.equal(f.task(4).attempt, null);
  assert.equal(f.advice(6).next, 'resume_project');
  assert.deepEqual(f.menu().actions.filter(o => o.kind === 'set_priority' && queued.some(r => r.taskId === o.taskId)), []);
});

test('a lost priority COMMIT response is reconciled; a later denied item cannot undo the first', async t => {
  const f = await bench(t);
  const original = DatabaseSync.prototype.exec;
  let cut = false;
  const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
    const result = original.call(this, sql);
    if (!cut && sql === 'COMMIT' && this.prepare('PRAGMA application_id').get()?.application_id === 41002
      && this.prepare('SELECT 1 FROM route_facts').get()) {
      cut = true;
      throw Error('lost_commit_reply');
    }
    return result;
  });
  try { await f.apply(9, 'set_priority', o => o.priority === 1); } finally { hook.mock.restore(); }
  assert.ok(cut);
  const after = f.frame();
  const other = f.option(10, 'set_priority', o => o.priority === 3);
  let live = true;
  const revoke = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
    const result = original.call(this, sql);
    if (sql === 'BEGIN IMMEDIATE') live = false;
    return result;
  });
  try {
    const outcome = await f.actions.execute({ ...f.grant, authorized: () => live }, other.command);
    assert.equal(outcome.reason, 'forbidden');
  } finally { revoke.mock.restore(); }
  assert.equal(live, false);
  assert.deepEqual(after, f.frame());
  assert.equal(f.advice(9).priority, 1);
  assert.equal(f.advice(10).priority, 2);
});

test('independent evidence missing, changed, or expired never authorizes the synthetic decision', async t => {
  const faults: DemoFaults = {};
  const f = await bench(t, faults);
  const inspect = FixtureLedger.prototype.review;
  const hook = t.mock.method(FixtureLedger.prototype, 'review', function(this: FixtureLedger,
    ...[cursor, intent, permit, read]: Parameters<typeof inspect>) {
    return inspect.call(this, cursor, intent, permit, (...args) => {
      const saved = read(...args);
      assert.ok(saved.independent);
      return { ...saved, independent: { ...saved.independent, verificationId: 'f'.repeat(64) } };
    });
  });
  try { assert.equal((await f.execute(2, 'verify')).reason, 'review_required'); } finally { hook.mock.restore(); }
  assert.equal(f.advice(2).next, 'verify');
  faults.missingReview = true;
  await f.apply(2, 'verify');
  assert.equal(f.advice(2).independent, null);
  assert.equal((await f.execute(2, 'approve')).reason, 'review_required');
  assert.equal((await f.execute(18, 'approve')).reason, 'review_required');
  faults.missingReview = false;
  const proof = f.advice(18).independent!;
  const stale = f.option(18, 'approve').command;
  f.move(proof.validUntil);
  assert.notEqual((await f.actions.execute(f.grant, stale)).status, 'applied');
  assert.equal((await f.execute(18, 'approve')).reason, 'review_required');
  assert.equal(f.metrics().drafts, 0);
});

test('two saved decisions, lost fake replies and explicit reconciliation are all per-target', async t => {
  const faults = { loseDraftResponse: true, missingReview: false };
  const f = await bench(t, faults);
  await f.apply(2, 'verify');
  assert.notEqual(f.advice(2).independent?.verificationId, f.advice(18).independent?.verificationId);
  for (const i of [2, 18]) {
    assert.equal(f.advice(i).next, 'approve');
    await f.apply(i, 'approve');
    assert.equal(f.advice(i).next, 'publish');
    faults.missingReview = true;
    const prior = f.metrics();
    assert.equal((await f.execute(i, 'publish')).reason, 'review_required');
    assert.deepEqual(f.metrics(), prior);
    faults.missingReview = false;
    assert.equal((await f.execute(i, 'publish')).reason, 'publication_unknown');
    assert.equal(f.task(i).status, 'publishing');
  }
  for (const i of [18, 2]) {
    await f.apply(i, 'publish');
    assert.equal(f.advice(i).next, 'published');
    assert.equal(f.advice(i).human, false);
  }
  assert.equal(f.metrics().pushes, 2);
  assert.equal(f.metrics().drafts, 2);
  const drafts = f.frame().reviews.map(r => r.draftPrId).filter(Boolean);
  assert.equal(new Set(drafts).size, 2);
});

test('publication approval rechecks the target and reviewer under the admitting writer', async t => {
  const faults: DemoFaults = {};
  const f = await bench(t, faults);
  const initial = f.frame();
  for (const change of ['headChanged', 'missingReview'] as const) {
    const choice = f.option(18, 'approve');
    const original = DatabaseSync.prototype.exec;
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
      const result = original.call(this, sql);
      if (sql === 'BEGIN IMMEDIATE' && this.prepare('PRAGMA application_id').get()?.application_id === 41002) {
        faults[change] = true;
      }
      return result;
    });
    try {
      const decision = await f.actions.execute(f.grant, choice.command);
      assert.equal(decision.reason, change === 'missingReview' ? 'review_required' : 'stale');
      assert.ok(faults[change]);
      assert.deepEqual(f.frame(), initial);
    } finally {
      hook.mock.restore();
      faults[change] = false;
    }
  }
  assert.equal(f.advice(18).next, 'approve');
  assert.equal(f.metrics().drafts, 0);
});
