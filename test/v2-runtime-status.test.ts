import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { deferred } from '../src/v2/fakes.ts';
import { Scheduler } from '../src/v2/scheduler/index.ts';
import { SchedulerDatabase } from '../src/v2/sqlite/database.ts';
import { RuntimeStatus } from '../src/v2/runtime-status/store.ts';
import { decodeSnapshot, StatusStream, TelemetryPump } from '../src/v2/runtime-status/index.ts';
import { scenario } from './fixtures/runtime-status.ts';
import { ProjectRegistry } from '../src/v2/project-registry/index.ts';
import { id } from './fixtures/owned.ts';
import { audit, other, short, syntheticSources, week } from './fixtures/scheduler.ts';

test('create-only preview cannot open, share a reader with or overwrite a regular 36001 installation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-boundary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'ordinary.sqlite');
  const preview = join(dir, 'preview.sqlite');
  const f = await syntheticSources({});
  const db = new SchedulerDatabase(path, 'create');
  const reader = db.reader(path);
  try {
    assert.throws(() => new RuntimeStatus(reader, db.generation, f.policy, f.clock), /preview_reader_only/);
    assert.throws(() => new SchedulerDatabase(path, 'create', true), /EEXIST/);
    assert.throws(() => new SchedulerDatabase(path, db.position(), true), /preview_create_only/);
    assert.equal(db.db.prepare('PRAGMA application_id').get()?.application_id, 36001);
    assert.equal(db.db.prepare("SELECT 1 FROM sqlite_schema WHERE name LIKE 'display_%'").get(), undefined);
  } finally { reader.close(); db.db.close(); }
  const temp = new SchedulerDatabase(preview, 'create', true);
  const pos = temp.position();
  temp.db.close();
  assert.throws(() => new SchedulerDatabase(preview, pos), /unsupported_database/);
  assert.throws(() => new SchedulerDatabase(preview, pos, true), /preview_create_only/);
});

test('empty synthetic session does not use mutable ports as a substitute for persisted facts', async t => {
  const f = await syntheticSources({});
  const harness = Scheduler.synthetic(f.policy, f.services);
  t.after(harness.close);
  const scope = { projects: [f.a.project.id], accounts: [] };
  const data = harness.display.read(scope);
  assert.equal(data.projects[0]!.repository, null);
  assert.equal(data.projects[0]!.issues.length, 0);
  assert.equal(data.accounts.length + data.agents.length + data.tasks.length, 0);
  assert.throws(() => harness.scheduler.backup('forbidden'), /preview_create_only/);
  assert.equal(harness.display.publicStatus().status, 'paused');
});

test('actual WAL view contains active sessions, shared hold, independent progress, sealed review and unknown exit', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const data = f.display.read(f.scope);
  const { revision, generation, root } = f.scheduler.position();
  assert.equal(data.cursor, [generation, revision, root].join(':'));
  assert.equal(data.observedAt, 1000);
  assert.equal(data.tasks.filter(t => t.status === 'running' && t.attempt?.session?.progressEvents === 1).length, 2);
  assert.equal(data.tasks.find(t => t.waitReason === 'quota_wait')?.attempt, null);
  assert.equal(data.quota.find(q => q.id === short)?.remaining, 0);
  assert.equal(data.quota.find(q => q.id === short)?.held, 1);
  assert.equal(data.accounts.filter(a => a.auth === 'expired').length, 1);
  assert.equal(data.projects.filter(p => p.status === 'paused').length, 1);
  assert.ok(data.tasks.some(t => t.recovery === 'reconciling'));
  assert.ok(data.reviews[0]!.diff?.digest);
  assert.equal(data.reviews[0]!.verification, 'unmeasured');
  assert.equal(data.reviews[0]!.approval, 'unmeasured');
  assert.equal(data.tasks.find(t => t.checkpointId)?.attempt?.gateConfirmed, true);
  assert.equal(f.display.publicStatus().status, 'reconciling');
  assert.doesNotMatch(JSON.stringify(data), /evidenceRef|diagnosticRef|private-session|do-not-store|credential|user-|not-for-display|worktree|prompt|namespace/i);
});

test('project and account grants constrain every task, route, agent, review and pool', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const projects = f.scope.projects.slice(2, 3);
  const accounts = f.scope.accounts.slice(2, 3);
  const one = f.display.read({ projects, accounts });
  assert.deepEqual(one.accounts.map(a => a.id), accounts);
  assert.deepEqual(one.projects.map(p => p.id), projects);
  assert.deepEqual(one.tasks.map(t => t.projectId), projects);
  assert.equal(one.agents.length, 1);
  assert.equal(one.quota.some(q => q.id === short), false);
  assert.throws(() => f.display.read({ projects, accounts: [] }), /display_forbidden/);
  assert.throws(() => f.display.read({ projects: ['other'], accounts }), /display_forbidden/);
  assert.throws(() => f.display.read({ projects, accounts: accounts[0] as unknown as string[] }), /display_forbidden/);
});

test('COMMIT fault: a concurrent committed reader cannot see in-flight quota or advance its cursor', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  const before = f.display.read(f.scope);
  const exec = DatabaseSync.prototype.exec;
  let intercepted = false;
  const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
    if (sql === 'COMMIT' && !intercepted &&
      Number(this.prepare('SELECT revision FROM scheduler_stamp').get()?.revision) > before.revision) {
      intercepted = true;
      assert.deepEqual(f.display.read(f.scope), before);
      throw new Error('synthetic_commit_failure');
    }
    return exec.call(this, sql);
  });
  try { assert.throws(f.sample, /synthetic_commit_failure/); }
  finally { hook.mock.restore(); }
  assert.equal(intercepted, true);
  assert.deepEqual(f.display.read(f.scope), before);
  f.sample();
  const after = f.display.read(f.scope);
  assert.equal(after.revision, before.revision + 1);
  assert.notEqual(after.cursor, before.cursor);
});

test('async read uses completion clock, accepts in-flight updates, rejects future measurements and rewind', async t => {
  let at = 1000;
  const f = await scenario(() => at);
  t.after(f.close);
  const wait = deferred<void>();
  const read = wait.promise.then(() => f.display.read(f.scope));
  at = 1100;
  f.sample();
  wait.resolve();
  const next = await read;
  assert.equal(next.observedAt, 1100);
  assert.ok(next.quota.some(q => q.observedAt === 1100));
  const future = structuredClone(next);
  future.agents[0]!.observedAt = 1101;
  assert.throws(() => decodeSnapshot(future, undefined, at));
  at = 1150;
  f.display.read(f.scope);
  at = 1110;
  assert.throws(() => f.display.read(f.scope), /display_rollback/);
});

test('same-revision expiry is monotone; fields, root, generation, size and binding cannot change', async t => {
  let now = 1000;
  const f = await scenario(() => now);
  t.after(f.close);
  const first = f.display.read(f.scope);
  now += 40_000;
  const stale = decodeSnapshot(f.display.read(f.scope), first, now);
  assert.equal(stale.accounts[0]!.freshness, 'stale');
  assert.throws(() => decodeSnapshot({ ...stale, paused: true }, stale, now));
  assert.throws(() => decodeSnapshot({ ...stale, credentialRef: 'excluded' }, undefined, now));
  assert.throws(() => decodeSnapshot({ ...stale, revision: 2 }, undefined, now));
  assert.throws(() => decodeSnapshot(first, stale, now));
  assert.throws(() => decodeSnapshot({ ...stale, cursor: stale.cursor.slice(0, -64) + '0'.repeat(64) }, stale, now));
  const wrong = structuredClone(stale);
  wrong.tasks[0]!.issueId = stale.tasks[1]!.issueId;
  assert.throws(() => decodeSnapshot(wrong, undefined, now));
});

test('telemetry producer: 1000 ticks before read + 1000 through durable completion = one pending slot', async () => {
  const read = deferred<number>();
  const saving = deferred<void>();
  const durable = deferred<void>();
  let reads = 0, writes = 0;
  const pump = new TelemetryPump(async () => { reads++; return read.promise; }, async sample => {
    assert.equal(sample, 1);
    writes++;
    saving.resolve();
    await durable.promise;
  });
  const first = pump.tick();
  for (let i = 0; i < 1000; ++i) assert.strictEqual(pump.tick(), first);
  read.resolve(1);
  await saving.promise;
  for (let i = 0; i < 1000; ++i) assert.strictEqual(pump.tick(), first);
  assert.deepEqual([reads, writes], [1, 1]);
  let drained = false;
  const stop = pump.close().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  durable.resolve();
  await stop;
  await assert.rejects(pump.tick(), /closed/);
  assert.deepEqual([reads, writes], [1, 1]);
});

test('producer clears pending only on failed or committed completion; retry is explicit', async () => {
  let reads = 0, published = 0;
  const pump = new TelemetryPump(async () => ++reads, async value => {
    if (value === 1) throw new Error('fsync');
    published = value;
  });
  await assert.rejects(pump.tick(), /fsync/);
  assert.equal(published, 0);
  await pump.tick();
  assert.equal(published, 2);
  await pump.close();
});

test('blocked SSE retains one frame, samples latest only on drain, then destroys stalled client', async t => {
  const f = await scenario(() => 1000);
  t.after(f.close);
  let samples = 0, writes = 0, aborted = 0;
  const stream = new StatusStream({
    authorized: () => true, continuous: () => true,
    read: () => { samples++; return f.display.read(f.scope); },
    sink: { write() { writes++; return false; }, end() { assert.fail('unexpected frame'); }, destroy() { aborted++; } },
  });
  stream.tick(0);
  for (let i = 1; i < 1000; ++i) stream.tick(i);
  assert.deepEqual([samples, writes, aborted], [1, 1, 0]);
  stream.drain();
  stream.tick(1000);
  stream.tick(11_000);
  assert.deepEqual([samples, writes, aborted], [2, 2, 1]);
  assert.equal(stream.closed, true);
});

test('legacy worker diagnostic only: deferred fs leaves at most one extra reservation; not wired to v2', async t => {
  // Controlled fixture uses a new private directory and a manual timer.
  // No worker, launchd, credential, account or user installation is touched.
  const { createTelemetry } = await import('../engine/care-record/' + 'telemetry.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'legacy-telemetry-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let tick!: () => Promise<void>;
  const source = createTelemetry(dir, 'synthetic/example', {
    now: () => 100, setInterval(step: typeof tick) { tick = step; return 1; }, clearInterval() {},
  });
  const update = source.update({ current: { number: 1, stage: 'prepare' }, status: 'running' });
  const beforeOpen = tick();
  // Enter the asynchronous open() but do not allow filesystem callbacks to
  // complete yet. A second promise = one extra queued legacy reservation.
  await Promise.resolve();
  const whileWriting = tick();
  for (let i = 0; i < 1000; ++i) assert.strictEqual(tick(), whileWriting);
  t.diagnostic('legacy extra reservation before durable completion: ' + Number(beforeOpen !== whileWriting));
  await Promise.all([update, whileWriting]);
  await source.close();
});

test('same repo: launch permit remains occupied; missing proof reconciles; confirmed history no longer blocks', async t => {
  const f = await syntheticSources({});
  const { a, entries } = f;
  const issueId = id<'issue'>(9801);
  const second = { ...a.task, id: id<'task'>(9802), issueId };
  const worktree = { ...a.plan.worktree, identity: 'second-worktree' };
  const spec = { ...a.plan, scope: { ...a.plan.scope, issueId, taskId: second.id }, worktree };
  const issue = { ...a.project.issues[0]!, id: issueId, externalId: '55555', number: 2, worktree };
  const project = { ...a.project, issues: [...a.project.issues, issue] };
  const projects = new ProjectRegistry(entries.map(e => e.profile), { read: () => a.observation }, f.clock);
  for (const entry of entries) projects.register(entry === a ? project : entry.project);
  const shared = { project, runtime: a.runtime, account: f.accounts.snapshot(a.profileId), alias: null, title: null };
  const h = Scheduler.synthetic(f.policy, { ...f.services, projects }, [
    { ...shared, spec: a.plan, initialTask: a.task }, { ...shared, spec, initialTask: second },
  ]);
  t.after(h.close);
  for (const observation of a.samples) h.scheduler.observe({ observation, remaining: 5, source: 'official' });
  await h.scheduler.control(a.repo, 'resume', audit);
  await h.scheduler.setPaused(false, audit);
  const read = () => h.display.read({ projects: [project.id], accounts: [a.account.id] });
  const wait = () => read().tasks.find(task => task.id === second.id)!.waitReason;
  assert.equal(wait(), null);
  const job = await h.scheduler.dispatch(a.ticket, audit);
  assert.equal(job.kind, 'committed');
  await Promise.race([f.waitForLaunch(a.plan.attemptId).promise, job.done]);
  assert.equal(read().projects[0]!.gate, 'released');
  assert.equal(wait(), 'occupied');
  f.controls.proof = false;
  f.finish(a.plan);
  assert.equal((await job.done).kind, 'hold');
  assert.equal(wait(), 'reconciling');
  assert.equal(read().projects[0]!.issues.find(i => i.id === issueId)!.waitReason, 'reconciling');
  f.controls.proof = true;
  assert.equal((await h.scheduler.recover(job.intent, audit)).kind, 'settled');
  assert.equal(read().tasks.find(task => task.id === a.task.id)!.attempt!.gateConfirmed, true);
  assert.equal(read().projects[0]!.gate, 'idle');
  assert.equal(wait(), null);
});

for (const kind of ['quota_limited', 'billing_blocked', 'unbound_pool'] as const) {
  test('a late ' + kind + ' warning changes only the same admission scope, never the newer attempt', async t => {
    const f = await syntheticSources({});
    const { a, b, c, entries, policy, services } = f;
    const h = Scheduler.synthetic(policy, { ...services, recovery: binding => ({
      binding, currentPolicyRevision: 2, observedAt: 100, validUntil: 150, evidenceRef: 'test-recovery',
      reason: { kind: 'human_recovery', actorId: 'test-operator' },
    }) }, entries.map(entry => ({ project: entry.project, runtime: entry.runtime, spec: entry.plan,
      initialTask: entry.task, account: f.accounts.snapshot(entry.profileId), alias: null, title: null })));
    t.after(h.close);
    const { scheduler, display } = h;
    for (const observation of [...a.samples, ...c.samples]) scheduler.observe({ observation, remaining: 3, source: 'official' });
    for (const entry of entries) await scheduler.control(entry.repo, 'resume', audit);
    await scheduler.setPaused(false, audit);
    const first = await scheduler.dispatch(a.ticket, audit);
    assert.equal(first.kind, 'committed');
    await f.waitForLaunch(a.plan.attemptId).promise;
    f.finish(a.plan);
    assert.equal((await first.done).kind, 'settled');
    const spec = { ...a.plan, attemptId: id<'attempt'>(9899), reservationId: id<'reservation'>(9900), fence: 'second' };
    const active = await scheduler.dispatch({ spec, previous: first.intent, priority: 1, input: a.ticket.input }, audit);
    assert.equal(active.kind, 'committed');
    await f.waitForLaunch(spec.attemptId).promise;
    try {
      const diagnosticRef = 'private-previous-report';
      const error = kind === 'billing_blocked' ? { kind, evidence: 'structured' as const, diagnosticRef }
        : { kind: 'quota_limited' as const, poolId: kind === 'unbound_pool' ? other : short,
          resetsAt: 130, evidence: 'structured' as const, diagnosticRef };
      const result = await scheduler.ingest(first.intent, [{ kind: 'complete', attemptId: a.plan.attemptId, version: 1,
        occurredAt: 100, sequence: 1, outcome: { kind: 'failed', error } }], audit);
      assert.equal(result.kind, 'hold');
      const snapshot = display.read({ projects: entries.map(e => e.project.id), accounts: entries.map(e => e.account.id) });
      assert.equal(snapshot.tasks.find(t => t.id === a.task.id)?.attempt?.id, spec.attemptId);
      assert.equal(snapshot.tasks.find(t => t.id === c.task.id)?.waitReason, null);
      assert.equal(snapshot.quota.find(q => q.id === other)?.status, 'available');
      assert.equal(JSON.stringify(snapshot).includes(diagnosticRef), false);
      const shared = snapshot.quota.find(q => q.id === short)!;
      if (kind === 'unbound_pool') {
        assert.equal(shared.status, 'available');
        assert.equal(snapshot.tasks.find(t => t.id === b.task.id)?.waitReason, null);
      } else {
        assert.equal(shared.remaining, null);
        assert.equal(shared.freshness, 'reconciling');
        assert.equal(shared.status, kind === 'quota_limited' ? 'limited' : 'unavailable');
        assert.equal(snapshot.tasks.find(t => t.id === b.task.id)?.waitReason,
          kind === 'quota_limited' ? 'quota_wait' : 'billing_blocked');
        if (kind === 'quota_limited') assert.equal(snapshot.quota.find(q => q.id === week)?.status, 'available');
        const refused = await scheduler.dispatch(b.ticket, audit);
        assert.equal(refused.kind, 'hold');
        assert.equal(refused.reason, kind);
      }
    } finally { f.finish(spec); await active.done; }
  });
}
