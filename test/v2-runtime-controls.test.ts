import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { SchedulerDatabase } from '../src/v2/sqlite/database.ts';
import { previewDiffs, type ActionGrant, type ActionKind } from '../src/v2/runtime-status/actions-contract.ts';
import { decodeSnapshot } from '../src/v2/runtime-status/decode.ts';
import { controlScenario } from './fixtures/runtime-controls.ts';
import type { DemoFaults } from './fixtures/control-review.ts';

async function operator(t: TestContext, faults: DemoFaults = {}) {
  let now = 1710000000000;
  const f = await controlScenario(() => now, faults);
  t.after(f.close);
  const grant: ActionGrant = { ...f.scope, capabilities: f.capabilities, authorized: () => true };
  const snapshot = () => decodeSnapshot(f.display.read(f.scope), undefined, now);
  const project = (i: number) => snapshot().projects.find(item => item.id === f.scope.projects[i])!;
  const task = (i: number) => snapshot().tasks.find(item => item.projectId === f.scope.projects[i])!;
  const review = (i: number) => snapshot().reviews.find(item => item.taskId === task(i).id)!;
  const menu = () => f.actions.menu(grant);
  function option(index: number, kind: ActionKind) {
    const current = menu();
    const rows = current.actions.filter(row => row.projectId === f.scope.projects[index] && row.kind === kind);
    const action = rows.find(row => row.available) ?? rows[0];
    assert.ok(action, index + ':' + kind);
    const request = { cursor: current.cursor, optionId: action.id, requestId: randomUUID() };
    return { action, request };
  }
  const execute = (i: number, kind: ActionKind) => f.actions.execute(grant, option(i, kind).request);
  async function apply(index: number, kind: ActionKind) {
    const before = snapshot();
    const result = await execute(index, kind);
    assert.equal(result.status, 'applied', kind + ':' + result.reason);
    const after = snapshot();
    assert.equal(after.cursor, result.cursor);
    assert.ok(after.revision > before.revision);
    return after;
  }
  return { ...f, grant, snapshot, project, task, review, menu, option, execute, apply, faults,
    advance(ms: number) { now += ms; } };
}

test('operations WAL is create-only and does not migrate or cross-open 36001 / 41001', t => {
  const root = mkdtempSync(join(tmpdir(), 'lam-control-isolation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [version, id] of [[false, 36001], [true, 41001], ['operations', 41002]] as const) {
    const path = join(root, id + '.sqlite');
    const db = new SchedulerDatabase(path, 'create', version);
    const stamp = db.position();
    try {
      assert.equal(db.db.prepare('PRAGMA application_id').get()?.application_id, id);
      const table = db.db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE name='review_facts'").get();
      assert.equal(Boolean(table), id === 41002);
    } finally { db.db.close(); }
    assert.throws(() => new SchedulerDatabase(path, 'create', 'operations'), /EEXIST/);
    assert.throws(() => new SchedulerDatabase(path, stamp, 'operations'), /preview_create_only/);
    if (id === 41002) {
      assert.throws(() => new SchedulerDatabase(path, stamp), /unsupported_database/);
      assert.throws(() => new SchedulerDatabase(path, stamp, true), /preview_create_only/);
    }
  }
});

test('only authenticated local menu contains exact diffs; frames and public status never include private values', async t => {
  const f = await operator(t);
  const frame = f.snapshot();
  assert.equal(frame.readOnly, false);
  assert.equal(frame.projects.length, 8);
  assert.equal(frame.tasks.filter(task => task.status === 'running').length, 2);
  const menu = f.menu();
  assert.equal(menu.cursor, frame.cursor);
  assert.equal(f.option(2, 'verify').action.diff?.body, previewDiffs[0].body);
  assert.equal(f.option(7, 'handoff').action.diff?.body, previewDiffs[1].body);
  assert.doesNotMatch(JSON.stringify(frame), /diff --git/);
  assert.doesNotMatch(JSON.stringify([frame, menu]), /private-session|not-for-display|synthetic-copy-check|profile-|do-not-store/);
  assert.doesNotMatch(JSON.stringify(f.display.publicStatus()), /diff|[ぁ-龠]|project-|approval|agentId|accountId/);
  assert.deepEqual(f.snapshot(), frame);
});

test('Issue, account, capability and live grant scope cannot be expanded with an option ID', async t => {
  const f = await operator(t);
  const before = f.snapshot();
  const project = f.scope.projects[6]!;
  const limited: ActionGrant = { projects: [project], accounts: [f.scope.accounts[6]!],
    capabilities: ['resume', 'select_project_route'], authorized: () => true };
  const options = f.actions.menu(limited).actions;
  assert.ok(options.length && options.every(o => o.projectId === project && limited.capabilities.includes(o.kind)
    && (!o.route || o.route.accountId === limited.accounts[0])));
  for (const req of [f.option(6, 'select_project_route'), f.option(6, 'disable'), f.option(2, 'verify')]) {
    assert.equal((await f.actions.execute(limited, req.request)).reason, 'forbidden');
  }
  const request = f.option(6, 'resume').request;
  for (const key of ['confirmed', 'approval', 'runSpec', 'accountId', 'role', 'diff', 'prompt', 'authorized']) {
    assert.equal((await f.actions.execute(f.grant, { ...request, [key]: true })).reason, 'invalid');
  }
  assert.equal((await f.actions.execute({ ...limited, accounts: [] }, request)).reason, 'forbidden');
  assert.equal((await f.actions.execute({ ...limited, authorized: () => false }, request)).reason, 'forbidden');
  assert.deepEqual(f.snapshot(), before);
});

test('expiry after command selection is rechecked at control admission and cannot write a change', async t => {
  const f = await operator(t);
  const before = f.snapshot();
  let live = true;
  const grant = { ...f.grant, authorized: () => live };
  const exec = DatabaseSync.prototype.exec;
  // An idle admission can run synchronously to COMMIT, so revoke exactly
  // when the writer starts, not after the caller receives the Promise.
  const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
    const result = exec.call(this, sql);
    if (sql === 'BEGIN IMMEDIATE') live = false;
    return result;
  });
  try {
    const result = await f.actions.execute(grant, f.option(6, 'resume').request);
    assert.equal(result.reason, 'forbidden');
  } finally { hook.mock.restore(); }
  assert.equal(live, false);
  assert.deepEqual(f.snapshot(), before);
});

test('Project route and Issue override bind the actual admitted account/agent/model/effort, no auto-run', async t => {
  const f = await operator(t);
  const original = f.project(6).issues[0]!.route!;
  const alternate = f.option(6, 'select_project_route').action.route!;
  assert.equal(alternate.model, 'synthetic-pro');
  assert.equal(alternate.effort, 'high');
  assert.notEqual(alternate.agentId, original.agentId);
  assert.notEqual(alternate.accountId, original.accountId);
  const stale = f.option(6, 'resume').request;
  await f.apply(6, 'select_project_route');
  assert.deepEqual(f.project(6).issues[0]!.route, alternate);
  assert.equal((await f.actions.execute(f.grant, stale)).reason, 'stale');
  await f.apply(6, 'select_issue_route');
  assert.deepEqual(f.project(6).issues[0]!.route, original);
  assert.equal(f.task(6).attempt, null);
  assert.equal((await f.execute(6, 'queue')).reason, 'dispatch_paused');
  await f.apply(6, 'resume');
  await f.apply(6, 'pause');
  await f.apply(6, 'disable');
  assert.equal((await f.execute(6, 'queue')).reason, 'disabled');
  await f.apply(6, 'enable');
  assert.equal(f.task(6).attempt, null);
  await f.apply(6, 'queue');
  assert.deepEqual(f.task(6).attempt?.effectiveRoute, original);
  assert.equal(f.task(6).attempt?.session?.status, 'active');
  assert.equal(f.metrics().spawns, 6);
});

test('stale account sample must be refreshed by the fake backend; alternate route actually executes', async t => {
  const f = await operator(t);
  await f.apply(6, 'select_issue_route');
  const target = f.project(6).issues[0]!.route!;
  await f.apply(6, 'resume');
  f.advance(31_000);
  const account = () => f.snapshot().accounts.find(item => item.id === target.accountId)!;
  assert.equal(account().freshness, 'stale');
  await f.apply(6, 'queue');
  assert.equal(account().freshness, 'current');
  assert.deepEqual(f.task(6).attempt?.effectiveRoute, target);
  assert.equal(f.task(6).attempt?.route.accountId, f.scope.accounts[7]);
});

test('one concurrent command, duplicate receipt and stale cursor never create a second dispatch', async t => {
  const f = await operator(t);
  await f.apply(6, 'resume');
  const { request } = f.option(6, 'queue');
  const other = { ...request, requestId: randomUUID() };
  const one = f.actions.execute(f.grant, request);
  assert.equal((await f.actions.execute(f.grant, other)).reason, 'busy');
  const result = await one;
  assert.equal(result.status, 'applied');
  assert.deepEqual(await f.actions.execute(f.grant, request), result);
  assert.equal((await f.actions.execute(f.grant, other)).reason, 'stale');
  assert.equal((await f.actions.execute(f.grant, { ...f.option(6, 'cancel').request, requestId: request.requestId })).reason, 'stale');
  assert.equal(f.metrics().spawns, 6);
});

test('Quota and expired account never dispatch; cancelling a used hold does not issue free capacity', async t => {
  const f = await operator(t);
  const started = f.metrics().spawns;
  assert.equal((await f.execute(1, 'queue')).reason, 'quota_wait');
  assert.equal((await f.execute(4, 'queue')).reason, 'auth_error');
  await f.apply(0, 'cancel');
  assert.equal(f.task(0).attempt?.status, 'interrupted');
  assert.equal(f.task(0).attempt?.gateConfirmed, true);
  assert.equal((await f.execute(1, 'queue')).reason, 'quota_wait');
  assert.equal((await f.execute(0, 'native_resume')).reason, 'quota_wait');
  assert.equal(f.metrics().spawns, started);
});

test('Pause and Disable do not destroy a live job; explicit cancellation and native resume retain session provenance', async t => {
  const f = await operator(t);
  const prior = f.task(3).attempt!;
  await f.apply(3, 'pause');
  assert.equal((await f.execute(3, 'resume')).reason, 'occupied');
  await f.apply(3, 'disable');
  assert.equal(f.task(3).attempt?.status, 'running');
  assert.equal(f.metrics().stops, 0);
  await f.apply(3, 'cancel');
  assert.equal(f.task(3).attempt?.gateConfirmed, true);
  assert.equal((await f.execute(3, 'native_resume')).reason, 'disabled');
  await f.apply(3, 'enable');
  assert.equal(f.task(3).status, 'blocked');
  for (const next of [2, 3]) {
    await f.apply(3, 'native_resume');
    const current = f.task(3).attempt!;
    assert.equal(current.number, next);
    assert.equal(current.session?.id, prior.session?.id);
    assert.notEqual(current.id, prior.id);
    assert.equal(current.status, 'running');
    await f.apply(3, 'cancel');
  }
  assert.equal(f.metrics().stops, 3);
});

test('reconcile cannot requeue or fabricate a launch; explicit continuation uses a new Attempt', async t => {
  const f = await operator(t);
  assert.equal(f.task(5).recovery, 'reconciling');
  assert.equal(f.task(5).attempt?.gateConfirmed, false);
  assert.ok(!f.menu().actions.some(o => o.kind === 'native_resume' && o.projectId === f.scope.projects[5]));
  await f.apply(5, 'reconcile');
  assert.equal(f.task(5).attempt?.gateConfirmed, true);
  assert.equal(f.task(5).status, 'blocked');
  assert.equal(f.metrics().spawns, 5);
  await f.apply(5, 'native_resume');
  assert.equal(f.metrics().spawns, 6);
  assert.equal(f.task(5).attempt?.number, 2);
});

test('only failed verification permits explicit handoff; an interrupted repair cannot reset the repair budget', async t => {
  const f = await operator(t);
  const prior = f.task(7).attempt!;
  assert.equal(f.review(7).verification, 'failed');
  assert.equal((await f.execute(7, 'approve')).reason, 'verification_required');
  assert.equal((await f.execute(7, 'publish')).reason, 'verification_required');
  const { request } = f.option(7, 'handoff');
  f.faults.headChanged = true;
  assert.equal((await f.execute(7, 'handoff')).reason, 'stale');
  assert.equal(f.metrics().spawns, 5);
  f.faults.headChanged = false;
  await f.apply(7, 'handoff');
  assert.equal((await f.actions.execute(f.grant, request)).reason, 'stale');
  const current = f.task(7).attempt!;
  assert.equal(current.number, 2);
  assert.equal(current.stage, 'repair');
  assert.notEqual(current.session?.id, prior.session?.id);
  assert.equal(f.task(7).checkpointId, f.review(7).checkpointId);
  await f.apply(7, 'cancel');
  assert.equal((await f.execute(7, 'native_resume')).reason, 'unsupported');
  assert.equal(f.metrics().drafts + f.metrics().pushes, 0);
});

test('approval is separately granted on a verified seal and cannot be used by a non-publisher', async t => {
  const f = await operator(t);
  const display = f.option(2, 'verify');
  assert.equal((await f.execute(2, 'approve')).reason, 'verification_required');
  display.action.diff!.body = 'not a file and not a grant';
  await f.apply(2, 'verify');
  assert.equal(f.review(2).verification, 'passed');
  assert.equal(f.review(2).approval, 'pending');
  assert.equal((await f.execute(2, 'publish')).reason, 'approval_required');
  assert.equal(f.option(2, 'approve').action.diff?.body, previewDiffs[0].body);
  const stale = f.option(2, 'approve').request;
  await f.apply(6, 'resume');
  assert.equal((await f.actions.execute(f.grant, stale)).reason, 'stale');
  assert.equal(f.review(2).approval, 'pending');
  await f.apply(2, 'approve');
  const req = f.option(2, 'publish').request;
  assert.equal((await f.actions.execute({ ...f.grant, capabilities: ['approve'] }, req)).reason, 'forbidden');
  assert.equal(f.metrics().drafts, 0);
  await f.apply(2, 'publish');
  assert.equal(f.task(2).status, 'review');
  assert.ok(f.review(2).draftPrId);
  assert.equal((await f.actions.execute(f.grant, req)).reason, 'stale');
  assert.equal((await f.execute(2, 'publish')).reason, 'already_complete');
  assert.equal(f.metrics().drafts, 1);
  assert.equal(f.metrics().pushes, 1);
});

test('reject unverified, moved, expired, disabled and revoked grants before a fake send', async t => {
  const f = await operator(t);
  f.faults.denyVerification = true;
  assert.equal((await f.execute(2, 'verify')).reason, 'verification_required');
  f.faults.denyVerification = false;
  await f.apply(2, 'verify');
  f.faults.headChanged = true;
  assert.equal((await f.execute(2, 'approve')).reason, 'stale');
  f.faults.headChanged = false;
  await f.apply(2, 'approve');
  f.faults.headChanged = true;
  assert.equal((await f.execute(2, 'publish')).reason, 'stale');
  f.faults.headChanged = false;
  await f.apply(2, 'disable');
  assert.equal((await f.execute(2, 'publish')).reason, 'disabled');
  await f.apply(2, 'enable');
  const before = f.snapshot();
  const publish = f.option(2, 'publish').request;
  f.advance(300_000);
  const after = f.snapshot();
  decodeSnapshot(after, before, after.observedAt);
  assert.equal(f.review(2).approval, 'stale');
  assert.notEqual((await f.actions.execute(f.grant, publish)).status, 'applied');
  assert.equal((await f.execute(2, 'publish')).reason, 'approval_expired');
  await f.apply(2, 'approve');
  let live = true;
  const pending = f.actions.execute({ ...f.grant, authorized: () => live }, f.option(2, 'publish').request);
  live = false;
  assert.equal((await pending).reason, 'forbidden');
  assert.equal(f.metrics().pushes + f.metrics().drafts, 0);
  assert.equal(f.task(2).status, 'verifying');
});

for (const expire of [false, true]) {
  test('lost fake Draft response reconciles once' + (expire ? ' after explicit fresh approval' : ''), async t => {
    const f = await operator(t, { loseDraftResponse: true });
    await f.apply(2, 'verify');
    await f.apply(2, 'approve');
    const request = f.option(2, 'publish').request;
    const first = await f.actions.execute(f.grant, request);
    assert.equal(first.status, 'held');
    assert.equal(first.reason, 'publication_unknown');
    assert.equal(f.task(2).status, 'publishing');
    assert.equal(f.review(2).draftPrId, null);
    assert.equal(f.metrics().drafts, 1);
    assert.deepEqual(await f.actions.execute(f.grant, request), first);
    if (expire) {
      f.advance(300_000);
      assert.equal((await f.execute(2, 'publish')).reason, 'approval_expired');
      await f.apply(2, 'approve');
    }
    await f.apply(2, 'publish');
    assert.ok(f.review(2).draftPrId);
    assert.equal(f.metrics().drafts, 1);
    assert.equal(f.metrics().pushes, 1);
  });
}

for (const key of ['select_project_route', 'verify', 'approve'] as const) {
  test('failed ' + key + ' commit never leaks to the committed view or permits the next stage', async t => {
    const f = await operator(t);
    const project = key === 'select_project_route' ? 6 : 2;
    if (key === 'approve') await f.apply(2, 'verify');
    const prior = f.snapshot();
    const exec = DatabaseSync.prototype.exec;
    let seen = false;
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
      if (!seen && sql === 'COMMIT' && this.prepare('PRAGMA application_id').get()?.application_id === 41002 &&
        Number(this.prepare('SELECT revision FROM scheduler_stamp').get()?.revision) > prior.revision) {
        seen = true;
        assert.deepEqual(f.snapshot(), prior);
        throw new Error('synthetic-private-storage-diagnostic');
      }
      return exec.call(this, sql);
    });
    try {
      const held = await f.execute(project, key);
      assert.equal(held.reason, 'storage_unknown');
      assert.doesNotMatch(JSON.stringify(held), /diagnostic/);
    } finally { hook.mock.restore(); }
    assert.equal(seen, true);
    assert.deepEqual(f.snapshot(), prior);
    assert.equal(f.metrics().drafts, 0);
    if (key === 'select_project_route') assert.equal(f.project(6).issues[0]!.route!.model, 'pinned-model');
    else assert.equal(f.option(2, 'publish').action.available, false);
    await f.apply(project, key);
  });
}

test('a successful route COMMIT with lost reply cannot launch a different profile than displayed', async t => {
  const f = await operator(t);
  const before = f.snapshot();
  const exec = DatabaseSync.prototype.exec;
  let seen = false;
  const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
    const result = exec.call(this, sql);
    if (!seen && sql === 'COMMIT' && this.prepare('PRAGMA application_id').get()?.application_id === 41002 &&
      Number(this.prepare('SELECT revision FROM scheduler_stamp').get()?.revision) > before.revision) {
      seen = true;
      throw new Error('fixture_lost_reply');
    }
    return result;
  });
  try { await f.apply(6, 'select_project_route'); }
  finally { hook.mock.restore(); }
  assert.equal(seen, true);
  const selected = f.project(6).issues[0]!.route!;
  assert.equal(selected.model, 'synthetic-pro');
  await f.apply(6, 'resume');
  await f.apply(6, 'queue');
  assert.deepEqual(f.task(6).attempt!.effectiveRoute, selected);
});

test('loss of the operator role after queuing cannot authorize a new launch or stop a different run', async t => {
  const f = await operator(t);
  await f.apply(6, 'resume');
  for (const [index, kind] of [[6, 'queue'], [3, 'cancel'], [5, 'reconcile'], [7, 'handoff']] as const) {
    const before = f.snapshot();
    let live = true;
    const pending = f.actions.execute({ ...f.grant, authorized: () => live }, f.option(index, kind).request);
    live = false;
    const atWithdrawal = f.snapshot();
    assert.equal((await pending).reason, 'forbidden');
    assert.deepEqual(atWithdrawal, before);
    assert.deepEqual(f.snapshot(), before, kind + ' advanced the durable cursor after withdrawal');
  }
  assert.equal(f.metrics().stops, 0);
  assert.equal(f.metrics().spawns, 5);
  assert.equal(f.task(3).status, 'running');
  assert.equal(f.task(6).attempt, null);
  await f.apply(3, 'cancel');
  assert.equal(f.metrics().stops, 1);
  assert.equal(f.task(3).attempt!.gateConfirmed, true);
});

test('withdrawn native resume leaves the previous binding intact for a fresh decision', async t => {
  const f = await operator(t);
  await f.apply(3, 'cancel');
  const before = f.snapshot();
  let live = true;
  const pending = f.actions.execute({ ...f.grant, authorized: () => live }, f.option(3, 'native_resume').request);
  live = false;
  assert.equal((await pending).reason, 'forbidden');
  assert.deepEqual(f.snapshot(), before);
  await f.apply(3, 'native_resume');
  assert.equal(f.task(3).attempt!.number, 2);
});

for (const [index, kind] of [[3, 'cancel'], [5, 'reconcile']] as const) {
  test(kind + ': revoke at the first Journal writer, after observation but before any durable effect', async t => {
    const f = await operator(t);
    const before = f.snapshot();
    const request = f.option(index, kind).request;
    let live = true;
    const exec = DatabaseSync.prototype.exec;
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
      const result = exec.call(this, sql);
      if (sql === 'BEGIN IMMEDIATE' && this.prepare('PRAGMA application_id').get()?.application_id === 41002) live = false;
      return result;
    });
    try {
      const result = await f.actions.execute({ ...f.grant, authorized: () => live }, request);
      assert.equal(result.reason, 'forbidden');
    } finally { hook.mock.restore(); }
    assert.equal(live, false);
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.metrics().stops, 0);
    await f.apply(index, kind);
    assert.equal(f.task(index).attempt!.gateConfirmed, true);
    assert.equal(f.metrics().stops, kind === 'cancel' ? 1 : 0);
  });
}

for (const after of [false, true]) {
  test('independent exit: ' + (after ? 'committed receipt may finish cleanup after logout'
    : 'failed commit cannot grant release and requires a new observation'), async t => {
    const f = await operator(t);
    const before = f.snapshot();
    const attempt = f.task(5).attempt!;
    const command = f.option(5, 'reconcile').request;
    let live = true;
    let cut = false;
    const exec = DatabaseSync.prototype.exec;
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
      if (!cut && sql === 'COMMIT' && this.prepare('PRAGMA application_id').get()?.application_id === 41002 &&
        this.prepare("SELECT json_extract(state,'$.terminal.kind') AS proof FROM launches WHERE attempt=?")
          .get(attempt.id)?.proof === 'exit_confirmed') {
        cut = true;
        if (!after) throw new Error('synthetic_terminal_commit_failed');
        const value = exec.call(this, sql);
        live = false;
        return value;
      }
      return exec.call(this, sql);
    });
    try {
      const result = await f.actions.execute({ ...f.grant, authorized: () => live }, command);
      assert.notEqual(result.status, 'applied');
      assert.equal(result.reason, after ? 'forbidden' : 'reconciling');
    } finally { hook.mock.restore(); }
    assert.equal(cut, true);
    assert.equal(f.task(5).attempt!.gateConfirmed, after);
    if (!after) {
      assert.deepEqual(f.snapshot(), before);
      await f.apply(5, 'reconcile');
    }
    assert.equal(f.task(5).attempt!.pendingReports, 0);
    assert.equal(f.task(5).attempt!.reservation, 'released');
    assert.equal(f.task(5).status, 'blocked');
    assert.equal(f.metrics().spawns, 5);
  });
}
