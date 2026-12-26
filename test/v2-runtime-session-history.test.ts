import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { boundHistory, sessionHistory } from '../src/v2/runtime-status/projection.ts';
import { ownedFixture, sessionId } from './fixtures/owned.ts';
import { decodeSnapshot, maxSnapshotBytes } from '../src/v2/runtime-status/decode.ts';
import { historyLimit, type SessionEvent } from '../src/v2/runtime-status/contract.ts';
import { audit } from './fixtures/scheduler.ts';
import { controlScenario } from './fixtures/runtime-controls.ts';
import { scenario } from './fixtures/runtime-status.ts';

test('session history projects scoped journal headers without private agent data', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const snapshot = f.display.read(f.scope);
  const active = snapshot.tasks.find(task => task.status === 'running')!;
  assert.deepEqual(active.attempt?.session?.history, [
    { kind: 'session', sequence: 1, occurredAt: 1000 },
    { kind: 'progress', sequence: 2, occurredAt: 1000 },
  ]);
  const review = snapshot.tasks.find(task => task.checkpointId)!;
  assert.equal(review.attempt?.session?.history?.at(-1)?.kind, 'complete');
  assert.doesNotMatch(JSON.stringify(snapshot), /not-for-display|private-session|messageRef|diagnosticRef|nativeId/);
  const projects = [active.projectId];
  const accounts = [active.attempt!.route.accountId!];
  const restricted = f.display.read({ projects, accounts });
  assert.deepEqual(restricted.tasks, [active]);
  assert.throws(() => f.display.read({ projects, accounts: [] }), /display_forbidden/);
  assert.throws(() => decodeSnapshot({ ...restricted, tasks: [active, review] }));
  assert.doesNotMatch(JSON.stringify(f.display.publicStatus()), /history|sequence|occurredAt/);
});

test('strict bounded suffix rejects gaps, extra content, invalid clocks, false totals and early completion', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const snapshot = f.display.read(f.scope);
  const attempt = snapshot.tasks.find(task => task.status === 'running')!.attempt!;
  const session = attempt.session!;
  const [start, progress] = session.history!;
  for (const invalid of [
    false, {}, [], [start], [progress, start], [start, start], [start, { ...progress, messageRef: 'private' }],
    [start, { ...progress, kind: 'tool' }], [start, { ...progress, sequence: 3 }],
    [start, { ...progress, occurredAt: 1001 }], [start, { ...progress, occurredAt: -1 }],
    [{ ...start, kind: 'complete' }, progress], [start, { ...progress, kind: 'quota' }],
  ]) {
    session.history = invalid as SessionEvent[];
    assert.throws(() => decodeSnapshot(snapshot), /invalid_runtime_status/);
  }
  // A native resume may inherit the session without a new session event.
  attempt.lastSequence = session.lastSequence = 0;
  session.progressEvents = 0;
  session.history = [];
  assert.deepEqual(decodeSnapshot(snapshot), snapshot);
  attempt.lastSequence = session.lastSequence = session.progressEvents = 1;
  session.history = [{ ...progress!, sequence: 1 }];
  assert.deepEqual(decodeSnapshot(snapshot), snapshot);
  attempt.lastSequence = session.lastSequence = historyLimit + 1;
  session.progressEvents = historyLimit;
  session.history = Array.from({ length: historyLimit }, (_, i) => ({ ...progress!, sequence: i + 2 }));
  assert.deepEqual(decodeSnapshot(snapshot), snapshot);
  session.history.unshift(start!);
  assert.throws(() => decodeSnapshot(snapshot), /invalid_runtime_status/);
});

test('history yields to the existing UTF-8 size limit without changing cursors or truncating required data', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const frame = f.display.read(f.scope);
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let size = bytes(frame);
  // Expand the visible catalog, retaining valid IDs and per-project bounds.
  for (const project of frame.projects) {
    while (project.issues.length < 250 && size <= maxSnapshotBytes) {
      const issue = { id: randomUUID(), number: project.issues.length + 100, title: '漢'.repeat(100),
        route: null, waitReason: null, retryAt: null };
      size += bytes(issue) + (project.issues.length ? 1 : 0);
      project.issues.push(issue);
    }
    if (size > maxSnapshotBytes) break;
  }
  assert.equal(bytes(frame), size);
  assert.ok(size > maxSnapshotBytes);
  assert.throws(() => decodeSnapshot(frame), /invalid_runtime_status/);
  const summary = decodeSnapshot(boundHistory(structuredClone(frame)));
  assert.ok(summary.tasks.every(t => !t.attempt?.session || !Object.hasOwn(t.attempt.session, 'history')));
  assert.equal(summary.cursor, frame.cursor);
  assert.deepEqual(summary.projects, frame.projects);
  const later = boundHistory({ ...structuredClone(frame), observedAt: 1001 });
  assert.deepEqual(decodeSnapshot(later, summary), later);
  for (let i = 0; i < 4; ++i) frame.projects.at(-1)!.issues.push({ id: randomUUID(), number: null,
    title: '漢'.repeat(100), route: null, waitReason: null, retryAt: null });
  assert.throws(() => decodeSnapshot(boundHistory(frame)), /invalid_runtime_status/);
});

test('SQLite reads only the latest headers of the bound attempt and rejects mismatched evidence', t => {
  const { execution } = ownedFixture(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE journal(attempt TEXT, stream TEXT, position INTEGER, item TEXT)');
  const id = execution.attempt.id;
  const lastSequence = historyLimit + 2;
  const e = { ...execution, task: { ...execution.task, sessionId },
    attempt: { ...execution.attempt, sessionId, lastSequence } };
  const insert = db.prepare("INSERT INTO journal VALUES (?, 'events', ?, ?)");
  for (let i = 0; i < lastSequence; ++i) {
    const header = { version: 1, attemptId: id, sequence: i + 1, occurredAt: 100 + i };
    insert.run(id, i, JSON.stringify(i ? { ...header, kind: 'progress', messageRef: 'not-for-display' }
      : { ...header, kind: 'session', session: { id: sessionId, taskId: e.task.id } }));
    insert.run('other', i, JSON.stringify({ ...header, kind: 'quota' }));
  }
  const history = sessionHistory(db, e)!;
  assert.equal(history.length, historyLimit);
  assert.deepEqual(history[0], { sequence: 3, occurredAt: 102, kind: 'progress' });
  assert.equal(history.at(-1)?.sequence, lastSequence);
  assert.equal(sessionHistory(db, { ...e, evidenceConflict: true }), null);
  assert.throws(() => sessionHistory(db, { ...e, task: { ...e.task, sessionId: null } }), /display_binding/);
  assert.throws(() => sessionHistory(db, { ...e, attempt: { ...e.attempt, lastSequence: lastSequence + 1 } }), /display_binding/);
  db.prepare("UPDATE journal SET item=json_set(item,'$.attemptId','other') WHERE position=?").run(lastSequence - 1);
  assert.throws(() => sessionHistory(db, e), /display_binding/);
});

test('conflicting reports cannot inflate session totals or break other dashboard rows', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const before = f.display.read(f.scope);
  const active = before.tasks.find(task => task.status === 'running')!;
  const { intent } = f.scheduler.view().activeJobs.find(job => job.intent.taskId === active.id)!;
  const report = { version: 1 as const, attemptId: intent.attemptId, sequence: 2, occurredAt: 1000, kind: 'progress' as const };
  for (const messageRef of ['first-conflict', 'second-conflict']) {
    await f.scheduler.ingest(intent, [{ ...report, messageRef }],
      { ...audit, observedAt: 1000, eventAt: 1000 });
  }
  const after = f.display.read(f.scope);
  const row = after.tasks.find(task => task.id === active.id)!;
  assert.equal(row.recovery, 'review');
  assert.equal(row.attempt?.session?.history, null);
  assert.equal(row.attempt?.session?.progressEvents, 1);
  assert.equal(row.attempt?.lastSequence, 2);
  assert.equal(after.tasks.length, before.tasks.length);
});

test('handoff does not expose a prior session while the replacement attempt awaits its first report', async t => {
  const f = await controlScenario(() => 1710000000000);
  t.after(f.close);
  const projectId = f.scope.projects[7]!;
  const current = () => f.display.read(f.scope).tasks.find(task => task.projectId === projectId)!.attempt!;
  const previous = current();
  assert.ok(previous.session);
  const grant = { ...f.scope, capabilities: f.capabilities, authorized: () => true };
  const menu = f.actions.menu(grant);
  const option = menu.actions.find(o => o.kind === 'handoff' && o.projectId === projectId && o.available)!;
  const snapshots: typeof previous[] = [];
  const result = await f.actions.execute({ ...grant, authorized() {
    snapshots.push(current());
    return true;
  } }, { cursor: menu.cursor, requestId: randomUUID(), optionId: option.id });
  assert.equal(result.status, 'applied');
  const pending = snapshots.filter(attempt => attempt.number === 2 && !attempt.lastSequence);
  assert.ok(pending.length);
  assert.ok(pending.every(attempt => attempt.session === null));
  const next = current();
  assert.ok(next.session);
  assert.notEqual(next.session.id, previous.session.id);
  assert.deepEqual(next.session.history?.map(e => e.kind), ['session', 'progress']);
});
