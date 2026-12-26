import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { deferred } from '../src/v2/fakes.ts';
import type { LaunchIntent } from '../src/v2/launch-intent.ts';
import { ProjectRegistry } from '../src/v2/project-registry/index.ts';
import { QuotaManager } from '../src/v2/quota-manager/index.ts';
import { Scheduler, restoreBackup, type Dispatch, type Services, type Ticket } from '../src/v2/scheduler/index.ts';
import { admissionFor } from '../src/v2/sqlite/database.ts';
import { SQLiteExecutionStore } from '../src/v2/sqlite/store.ts';
import { SQLiteSupervisorJournal } from '../src/v2/supervisor/sqlite-journal.ts';
import { checkpoint, id } from './fixtures/owned.ts';
import { audit, other, query, setup, short, week } from './fixtures/scheduler.ts';

test('Scheduler: real Domain + Gate + Quota + Supervisor through independent exit and ACK', async t => {
  const f = await setup(t);
  assert.deepEqual(f.scheduler.routeFor(f.a.plan.scope, 'implement'), f.a.plan.route);
  const result = await f.scheduler.dispatch(f.a.ticket, audit);
  assert.equal(result.kind, 'committed', JSON.stringify(result));
  assert.equal(f.scheduler.view().status, 'active');
  const launch = await Promise.race([f.waitForLaunch(result.intent.attemptId).promise, result.done]);
  assert.equal(launch, undefined, JSON.stringify(launch));
  f.finish(f.a.plan);
  const final = await result.done;
  assert.equal(final.kind, 'settled', JSON.stringify(final));
  assert.equal(f.controls.activate, 1);
  assert.deepEqual(f.rows('SELECT confirmed FROM attempts'), [{ confirmed: 1 }]);
  assert.deepEqual(f.rows('SELECT state FROM holds'), [{ state: 'used' }]);
  assert.deepEqual(f.rows('SELECT 1 FROM inbox WHERE NOT processed'), []);
  assert.deepEqual(f.rows('SELECT 1 FROM deliveries WHERE NOT ack'), []);
  assert.equal(f.reopen().view().status, 'idle');
});

type Fixture = Awaited<ReturnType<typeof setup>>;
async function child(f: Fixture, index: number, crash?: string) {
  const args = JSON.stringify({ path: f.path, index, position: f.scheduler.position(), crash });
  const proc = fork(new URL('./fixtures/scheduler-child.ts', import.meta.url), [args], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(proc, 'exit').then(([code]) => code);
  const first = await Promise.race([once(proc, 'message').then(v => v[0]), exit]);
  assert.equal(first, 'ready');
  return { async run() {
    const reply = once(proc, 'message').then(([message]) => message as { kind: string; spawned: number });
    proc.send('go');
    if (crash) {
      assert.equal(await exit, crash === 'before' ? 71 : 72);
      return null;
    }
    const message = await Promise.race([reply, exit.then(() => null)]);
    assert.ok(message);
    assert.equal(await exit, 0);
    return message;
  } };
}

async function active(f: Fixture, result: Dispatch) {
  assert.equal(result.kind, 'committed', JSON.stringify(result));
  const launch = await Promise.race([f.waitForLaunch(result.intent.attemptId).promise, result.done]);
  assert.equal(launch, undefined, JSON.stringify(launch));
  return result;
}

test('scoped controls require synchronous permission before enabling a repo or resuming the scheduler', async t => {
  const f = await setup(t, { paused: true });
  await f.scheduler.control(f.a.repo, 'disable', audit);
  const before = f.scheduler.view();
  const controls = () => f.rows('SELECT repo,command FROM scheduler_controls');
  const history = controls();
  const invalid: Array<() => void> = [() => false, async () => false, async () => {}, async () => { throw Error('revoked'); }];
  for (const permit of invalid) {
    await assert.rejects(f.scheduler.controlPilot(f.a.repo, 'enable', audit, permit), /permission_changed/);
    await assert.rejects(f.scheduler.setPaused(false, audit, permit), /permission_changed/);
  }
  assert.deepEqual(f.reopen().view(), before);
  assert.deepEqual(controls(), history);
  const permit = () => {};
  await f.scheduler.controlPilot(f.a.repo, 'enable', audit, permit);
  await f.scheduler.setPaused(false, audit, permit);
  assert.equal(f.scheduler.view().paused, false);
  assert.equal(f.scheduler.view().repositories.find(r => r.id === f.a.repo)?.status, 'enabled');
});

test('empty or unregistered sweep scope cannot reconcile another repository on recovery', async t => {
  const f = await setup(t);
  const a = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
  f.controls.proof = false;
  f.finish(f.a.plan);
  assert.equal((await a.done).kind, 'hold');
  f.controls.proof = true;
  const before = f.reopen().view();
  assert.equal(before.activeJobs.length, 1);
  for (const repo of ['', '999999']) {
    await assert.rejects(f.scheduler.sweep(audit, repo), /repository/);
    assert.deepEqual(f.scheduler.view(), before);
  }
  assert.deepEqual(await f.scheduler.sweep(audit, f.b.repo), []);
  assert.deepEqual(f.scheduler.view(), before);
  assert.deepEqual(await f.scheduler.sweep(audit, f.a.repo), [{ kind: 'settled', intent: a.intent }]);
  assert.equal(f.controls.spawn, 1);
});

function empty(f: Fixture) {
  assert.equal(f.scheduler.view().status, 'idle');
  for (const table of ['attempts', 'holds', 'units', 'dispatches', 'outbox', 'audit', 'reservations', 'launches']) {
    assert.deepEqual(f.rows('SELECT * FROM ' + table), [], table);
  }
  assert.deepEqual(f.rows("SELECT * FROM ownership WHERE json_extract(state,'$.run') IS NOT NULL"), []);
  assert.equal(f.controls.spawn, 0);
}

test('two OS processes race on last shared slot; no partial loser and independent pool still runs', async t => {
  const f = await setup(t);
  const [a, b] = await Promise.all([child(f, 0), child(f, 1)]);
  const results = await Promise.all([a.run(), b.run()]);
  assert.deepEqual(results.map(v => v?.kind).sort(), ['committed', 'hold']);
  assert.deepEqual(results.map(v => v?.spawned).sort(), [0, 1]);
  for (const table of ['holds', 'attempts', 'dispatches', 'reservations', 'launches']) {
    assert.deepEqual(f.rows('SELECT COUNT(*) AS n FROM ' + table), [{ n: 1 }], table);
  }
  assert.deepEqual(f.rows('SELECT pool FROM units ORDER BY pool'), [{ pool: short }, { pool: week }]);
  assert.deepEqual(f.rows("SELECT COUNT(*) AS n FROM ownership WHERE json_extract(state,'$.run') IS NOT NULL"), [{ n: 1 }]);
  const c = await active(f, await f.scheduler.dispatch(f.c.ticket, audit));
  f.finish(f.c.plan);
  assert.equal((await c.done).kind, 'settled');
  assert.equal(f.reopen().view().activeJobs.length, 1);
});

for (const boundary of ['before', 'after']) {
  test('real process crash ' + boundary + ' booking COMMIT: all-or-none after restart', async t => {
    const f = await setup(t);
    await (await child(f, 0, boundary)).run();
    f.reopen();
    if (boundary === 'before') {
      empty(f);
      const result = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
      f.finish(f.a.plan);
      assert.equal((await result.done).kind, 'settled');
    } else {
      assert.equal(f.scheduler.view().activeJobs.length, 1);
      const duplicate = await f.scheduler.dispatch(f.a.ticket, audit);
      assert.equal(duplicate.kind, 'hold');
      assert.equal(duplicate.reason, 'pending');
      assert.deepEqual(duplicate.intent, f.scheduler.view().activeJobs[0]!.intent);
      assert.equal((await f.scheduler.sweep(audit))[0]?.kind, 'hold');
      assert.equal(f.controls.spawn, 0);
      assert.equal((await f.scheduler.cancel(duplicate.intent!, audit)).kind, 'settled');
      assert.deepEqual(f.rows('SELECT state FROM holds'), [{ state: 'unused' }]);
    }
  });
}

for (const after of [false, true]) {
  test('writer callback sees committed-only view; ' + (after ? 'lost acknowledgement' : 'failed write'), async t => {
    const f = await setup(t);
    const original = DatabaseSync.prototype.exec;
    let injected = false;
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
      if (!injected && sql === 'COMMIT' && this.prepare('SELECT 1 FROM dispatches').get()) {
        injected = true;
        assert.equal(f.scheduler.view().status, 'idle');
        assert.deepEqual(f.scheduler.view().activeJobs, []);
        if (after) original.call(this, sql);
        throw new Error('lost_response');
      }
      return original.call(this, sql);
    });
    const result = await f.scheduler.dispatch(f.a.ticket, audit);
    hook.mock.restore();
    assert.ok(injected);
    assert.equal(result.kind, 'hold');
    assert.equal(f.controls.spawn, 0);
    if (!after) empty(f);
    else {
      assert.equal(result.reason, 'pending');
      assert.equal(f.reopen().view().activeJobs.length, 1);
      assert.equal((await f.scheduler.dispatch(f.b.ticket, audit)).kind, 'hold');
      assert.equal((await f.scheduler.cancel(result.intent!, audit)).kind, 'settled');
      assert.equal(f.scheduler.view().status, 'idle');
    }
  });
}

test('weekly refusal rolls back the short window, spend, Gate and Domain together', async t => {
  const f = await setup(t, { weekly: 0 });
  assert.equal((await f.scheduler.dispatch(f.a.ticket, audit)).kind, 'hold');
  empty(f);
});

test('Pause and Disable serialize by repo; no long preflight under admission', async t => {
  const f = await setup(t);
  const entered = deferred<void>(), release = deferred<void>();
  const slow = f.client({ async preflight() { entered.resolve(); await release.promise; } });
  const attempt = slow.dispatch(f.a.ticket, audit);
  await entered.promise;
  await f.scheduler.control(f.a.repo, 'disable', audit);
  await f.scheduler.drain(f.a.repo, audit);
  await assert.rejects(f.scheduler.control(f.a.repo, 'resume', audit), /disabled/);
  release.resolve();
  assert.equal((await attempt).kind, 'hold');
  empty(f);
  const c = await active(f, await f.scheduler.dispatch(f.c.ticket, audit));
  await f.scheduler.drain(f.c.repo, audit);
  assert.equal(f.controls.stopped, 0);
  assert.equal(f.scheduler.view().activeJobs.length, 1);
  f.finish(f.c.plan);
  assert.equal((await c.done).kind, 'settled');
  await f.scheduler.control(f.a.repo, 'enable', audit);
  await f.scheduler.setPaused(true, audit);
  assert.equal((await f.scheduler.dispatch(f.a.ticket, audit)).kind, 'hold');
  assert.equal(f.reopen().view().paused, true);
});

test('revocation, changed checkout and stale quota evidence cannot launch', async t => {
  const f = await setup(t);
  f.credentials.invalidate(f.a.profileId);
  assert.equal((await f.scheduler.dispatch(f.a.ticket, audit)).kind, 'hold');
  f.b.observation.diff = { ...f.b.observation.diff, digest: 'other' };
  assert.equal((await f.scheduler.dispatch(f.b.ticket, audit)).kind, 'hold');
  f.setNow(151);
  assert.equal((await f.scheduler.dispatch(f.c.ticket, audit)).kind, 'hold');
  empty(f);
});

test('one normalized restriction closes the shared pool for stale siblings, no account switch', async t => {
  const f = await setup(t);
  f.a.samples[0] = { ...f.a.samples[0]!, sequence: 2, status: 'limited', resetsAt: 130, observedAt: 100 };
  await f.accounts.refresh(f.a.plan.route, f.a.agent);
  assert.equal((await f.scheduler.dispatch(f.a.ticket, audit)).kind, 'hold');
  assert.equal((await f.scheduler.dispatch(f.b.ticket, audit)).kind, 'hold');
  empty(f);
  const c = await active(f, await f.scheduler.dispatch(f.c.ticket, audit));
  f.finish(f.c.plan);
  await c.done;
});

test('backup generation, exact sidecar preconditions, restore and standalone catalog separation', async t => {
  const f = await setup(t);
  const run = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
  f.finish(f.a.plan);
  await run.done;
  await f.scheduler.setPaused(true, audit);
  const file = f.path + '.backup';
  const receipt = await f.scheduler.backup(file);
  const restored = await restoreBackup(file, f.path + '.restored', receipt, f.scheduler.position());
  const copy = new Scheduler(f.path + '.restored', restored, f.policy, f.services);
  assert.deepEqual(copy.view(), f.scheduler.view());
  copy.close();
  assert.throws(() => new QuotaManager(f.path, f.clock));
  assert.throws(() => new SQLiteExecutionStore(f.path));
  assert.throws(() => new SQLiteSupervisorJournal(f.path));
  assert.throws(() => new Scheduler(f.path, { ...restored, generation: 'different' }, f.policy, f.services));
  assert.throws(() => new Scheduler(f.path + '.missing', restored, f.policy, f.services));
  await f.scheduler.setPaused(false, audit);
  await assert.rejects(restoreBackup(file, f.path + '.stale', receipt, f.scheduler.position()), /restore_stale/);
  assert.throws(() => new Scheduler(f.path + '.restored', f.scheduler.position(), f.policy, f.services), /scheduler_rollback/);
  assert.deepEqual(query(f.path + '.restored', 'SELECT COUNT(*) AS n FROM deliveries WHERE NOT ack'), [{ n: 0 }]);
});

for (const sql of ["DELETE FROM units", "DELETE FROM launches", "UPDATE ownership SET state='{}'", "DELETE FROM tasks"]) {
  test('reopen refuses partial restore: ' + sql, async t => {
    const f = await setup(t);
    const run = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
    f.finish(f.a.plan);
    await run.done;
    const position = f.scheduler.position();
    const db = new DatabaseSync(f.path);
    db.exec('PRAGMA foreign_keys=OFF;' + sql + '; DELETE FROM scheduler_dirty;');
    db.close();
    assert.throws(() => new Scheduler(f.path, position, f.policy, f.services), /scheduler_(projection|manifest)/);
  });
}

function retry(f: Fixture, previous: LaunchIntent): Ticket {
  return { previous, priority: 1, input: f.a.ticket.input, spec: { ...f.a.plan,
    attemptId: id<'attempt'>(900), reservationId: id<'reservation'>(901), fence: 'retry-1' } };
}

function decision(f: Fixture, cause: 'human_recovery' | 'quota_recovered'): NonNullable<Services['recovery']> {
  return binding => ({ binding, currentPolicyRevision: binding.spec.scope.policyRevision, observedAt: f.clock.now(),
    validUntil: 150, evidenceRef: 'recovery-reference', reason: cause === 'human_recovery'
      ? { kind: 'human_recovery', actorId: 'operator' } : { kind: 'quota_recovered' } });
}

test('explicit same-task requeue only after current measurement, not reset, stale report or expired sample', async t => {
  const f = await setup(t, { capacity: 3 });
  const first = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
  f.finish(f.a.plan, { kind: 'failed', error: { kind: 'quota_limited', poolId: short, resetsAt: 120,
    diagnosticRef: 'provider', evidence: 'structured' } });
  assert.equal((await first.done).kind, 'settled');
  const next = retry(f, first.intent);
  f.reopen({ recovery: decision(f, 'quota_recovered') });
  f.setNow(120);
  assert.equal((await f.scheduler.dispatch(next, audit)).kind, 'hold');
  f.a.samples[0] = { ...f.a.samples[0]!, observedAt: 120, sequence: 2 };
  await f.accounts.refresh(f.a.plan.route, f.a.agent);
  assert.equal((await f.scheduler.dispatch(next, audit)).kind, 'hold');
  f.scheduler.observe({ observation: f.a.samples[0]!, remaining: 1, source: 'official' });
  assert.equal((await f.client().dispatch(next, audit)).kind, 'hold');
  const second = await active(f, await f.scheduler.dispatch(next, audit));
  f.finish(next.spec);
  assert.equal((await second.done).kind, 'settled');
  assert.equal(f.controls.activate, 2);
  assert.deepEqual(f.rows('SELECT cause FROM dispatches ORDER BY seq'), [{ cause: 'initial' }, { cause: 'quota_recovered' }]);
  assert.deepEqual(f.rows('SELECT state FROM holds'), [{ state: 'used' }, { state: 'used' }]);
});

test('native resume is supplied by Session Recovery; runtime authorization is checked again after planning', async t => {
  const f = await setup(t, { capacity: 2 });
  const session = { id: id<'session'>(930), revision: 1, taskId: f.a.task.id, createdBy: f.a.plan.attemptId,
    nativeId: 'synthetic-session', namespace: f.a.plan.sessionNamespace, route: f.a.plan.route,
    worktree: f.a.plan.worktree, status: 'active' as const };
  f.controls.progress = [{ version: 1, sequence: 1, occurredAt: 100, attemptId: f.a.plan.attemptId, kind: 'session', session }];
  const first = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
  f.finish(f.a.plan);
  assert.equal((await first.done).kind, 'settled');
  f.controls.progress = [];
  f.setNow(102);
  const next = retry(f, first.intent);
  const resume = { ...next, spec: { ...next.spec, intent: { kind: 'native_resume' as const, sessionId: session.id } },
    input: { kind: 'native_resume' as const, nativeId: session.nativeId, prompt: 'continue' } };
  const evidence = decision(f, 'human_recovery');
  let activeEvidence = true;
  f.reopen({ recovery(binding) {
    if (!activeEvidence) return null;
    return { ...evidence(binding)!, session: { ...session, status: 'resumable' } };
  } });
  assert.equal((await f.scheduler.dispatch(next, audit)).kind, 'hold');
  assert.equal((await f.scheduler.dispatch({ ...resume, input: { ...resume.input, nativeId: 'different' } }, audit)).kind, 'hold');
  activeEvidence = false;
  assert.equal((await f.scheduler.dispatch(resume, audit)).kind, 'hold');
  activeEvidence = true;
  const second = await active(f, await f.scheduler.dispatch(resume, audit));
  f.finish(next.spec);
  assert.equal((await second.done).kind, 'settled');
  assert.equal(f.controls.spawn, 2);
});

test('old Attempt contradiction blocks repository but does not mutate a later task head', async t => {
  const f = await setup(t, { capacity: 3 });
  const first = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
  f.finish(f.a.plan);
  assert.equal((await first.done).kind, 'settled');
  f.reopen({ recovery: decision(f, 'human_recovery') });
  const next = retry(f, first.intent);
  const second = await active(f, await f.scheduler.dispatch(next, audit));
  const { workerId, ownerEpoch, fence, attemptId, reservationId } = first.intent;
  const result = await f.scheduler.ingest(first.intent, [{ kind: 'never_started_confirmed', workerId, ownerEpoch,
    fence, attemptId, reservationId, launchIntent: first.intent }], audit);
  assert.equal(result.kind, 'hold');
  assert.equal(f.scheduler.view().repositories.find(r => r.id === f.a.repo)?.review, true);
  assert.equal(f.scheduler.view().activeJobs[0]?.intent.attemptId, second.intent.attemptId);
  assert.deepEqual(f.rows(`SELECT blocked FROM attempts WHERE id='${attemptId}'`), [{ blocked: 1 }]);
  assert.deepEqual(f.rows(`SELECT blocked FROM attempts WHERE id='${second.intent.attemptId}'`), [{ blocked: 0 }]);
  f.finish(next.spec);
  await second.done;
  assert.equal((await f.scheduler.dispatch(f.a.ticket, audit)).kind, 'hold');
  const independent = await active(f, await f.scheduler.dispatch(f.c.ticket, audit));
  f.finish(f.c.plan);
  await independent.done;
});

for (const kind of ['content_safety', 'unknown_agent_error', 'auth_error', 'billing_blocked'] as const) {
  test(kind + ' cannot be retried by quota recovery, human interruption or new Task UUID', async t => {
    const f = await setup(t, { capacity: 3 });
    const first = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
    f.finish(f.a.plan, { kind: 'failed', error: { kind, diagnosticRef: 'sensitive', evidence: 'structured' } });
    assert.equal((await first.done).kind, 'settled');
    const next = retry(f, first.intent);
    for (const cause of ['human_recovery', 'quota_recovered'] as const) {
      const client = f.client({ recovery: decision(f, cause) });
      assert.equal((await client.dispatch(next, audit)).kind, 'hold');
    }
    const task = { ...f.a.task, id: id<'task'>(955) };
    const spec = { ...next.spec, scope: { ...next.spec.scope, taskId: task.id } };
    assert.equal((await f.scheduler.dispatch({ task, spec, input: f.a.ticket.input, priority: 1 }, audit)).kind, 'hold');
    assert.equal(f.controls.spawn, 1);
  });
}

test('priority and per-repo turn survive restart; provider slots count reservations not only running jobs', async t => {
  const f = await setup(t, { capacity: 3, providerSlots: 1 });
  const [b, a] = await f.scheduler.step([f.b.ticket, { ...f.a.ticket, priority: 0 }], audit);
  assert.equal(b?.kind, 'hold');
  const first = await active(f, a!);
  f.finish(f.a.plan);
  assert.equal((await first.done).kind, 'settled');
  const next = retry(f, first.intent);
  f.reopen({ recovery: decision(f, 'human_recovery') });
  const [again, other] = await f.scheduler.step([next, f.b.ticket], audit);
  assert.equal(again?.kind, 'hold');
  const second = await active(f, other!);
  f.finish(f.b.plan);
  assert.equal((await second.done).kind, 'settled');
});

test('admission contention outlasts the former one-second deadline; independent repo can launch while waiting', async t => {
  const f = await setup(t);
  const release = deferred<void>(), entered = deferred<void>();
  const locked = admissionFor(f.path)(f.a.repo, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const first = f.scheduler.dispatch(f.a.ticket, audit);
  const second = await active(f, await f.scheduler.dispatch(f.c.ticket, audit));
  f.finish(f.c.plan);
  assert.equal((await second.done).kind, 'settled');
  await new Promise(resolve => setTimeout(resolve, 1050));
  assert.deepEqual(f.rows('SELECT COUNT(*) AS n FROM attempts'), [{ n: 1 }]);
  release.resolve();
  await locked;
  const run = await active(f, await first);
  f.finish(f.a.plan);
  assert.equal((await run.done).kind, 'settled');
});

for (const stage of ['booking', 'permit', 'spent', 'activation']) {
  test('revocation at ' + stage + ' commit never activates the stale route', async t => {
    const f = await setup(t);
    let revoked = false;
    const original = DatabaseSync.prototype.exec;
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
      const target = !revoked && sql === 'COMMIT' && (stage === 'booking'
        ? this.prepare('SELECT 1 FROM dispatches').get()
        : stage === 'permit' ? this.prepare("SELECT 1 FROM ownership WHERE json_extract(state,'$.run.phase')='released'").get()
          : this.prepare("SELECT 1 FROM launches WHERE json_extract(state,'$.decision.kind')='spent'" +
            (stage === 'activation' ? " AND json_extract(state,'$.decision.process') IS NOT NULL" : '')).get());
      original.call(this, sql);
      if (target) { revoked = true; f.credentials.invalidate(f.a.profileId); }
    });
    const result = await f.scheduler.dispatch(f.a.ticket, audit);
    assert.equal(result.kind, 'committed');
    assert.equal((await result.done).kind, 'hold');
    hook.mock.restore();
    assert.ok(revoked);
    assert.equal(f.controls.spawn, stage === 'activation' ? 1 : 0);
    assert.equal(f.controls.abandon, stage === 'activation' ? 1 : 0);
    assert.equal(f.controls.activate, 0);
    assert.equal(f.reopen().view().activeJobs.length, 1);
    assert.equal((await f.scheduler.dispatch(f.a.ticket, audit)).kind, 'hold');
    if (stage === 'booking') {
      assert.equal((await f.scheduler.cancel(result.intent, audit)).kind, 'settled');
    } else if (stage !== 'activation') {
      await assert.rejects(f.scheduler.cancel(result.intent, audit), /spawn_unknown/);
    }
  });
}

test('lost launch acknowledgement and unknown bootstrap remain held across restart, never re-spawned', async t => {
  for (const crash of [false, true]) {
    const f = await setup(t);
    f.controls.lost = !crash;
    f.controls.crash = crash;
    const result = await f.scheduler.dispatch(f.a.ticket, audit);
    assert.equal(result.kind, 'committed');
    assert.equal((await result.done).kind, 'hold');
    f.reopen();
    assert.equal((await f.scheduler.sweep(audit))[0]?.kind, 'hold');
    assert.equal((await f.scheduler.dispatch(f.a.ticket, audit)).kind, 'hold');
    assert.equal((await f.scheduler.dispatch(f.b.ticket, audit)).kind, 'hold');
    assert.equal(f.controls.spawn, 1);
    assert.deepEqual(f.rows('SELECT state FROM holds'), [{ state: 'held' }]);
  }
});

test('candidate waits for the retained seal, then explicit authorized handoff admits repair', async t => {
  const f = await setup(t, { capacity: 3 });
  const first = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
  const seal = { ...checkpoint, attemptId: first.intent.attemptId, scope: f.a.plan.scope, worktree: f.a.plan.worktree };
  f.finish(f.a.plan, { kind: 'candidate', checkpointId: seal.id });
  assert.equal((await first.done).kind, 'hold');
  assert.equal(f.scheduler.view().activeJobs.length, 1);
  f.reopen({ feed: { async seal(channel, key) {
    assert.deepEqual(channel.intent, first.intent);
    assert.equal(key, seal.id);
    return { ...channel, checkpoint: seal };
  } } });
  assert.equal((await f.scheduler.recover(first.intent, audit)).kind, 'settled');
  const next = retry(f, first.intent);
  const spec = { ...next.spec, diff: seal.diff, stage: 'repair' as const,
    intent: { kind: 'handoff' as const, checkpointId: seal.id } };
  const input = { kind: 'handoff' as const, checkpoint: seal, prompt: 'repair from reviewed seal' };
  f.setNow(102);
  Object.assign(f.a.observation, { diff: seal.diff, revision: 2, observedAt: 101 });
  let authorized = false;
  f.reopen({ recovery(binding) {
    return { ...decision(f, 'human_recovery')(binding)!, checkpoint: seal,
      handoffActorId: authorized ? 'reviewer' : '', reason: { kind: 'repair', verification: {
        verdict: 'failed', evidenceRef: 'synthetic-check', checkpointId: seal.id, diff: seal.diff, scope: seal.scope,
      } } };
  } });
  const request = { ...next, spec, input };
  assert.equal((await f.scheduler.dispatch(request, audit)).kind, 'hold');
  authorized = true;
  assert.equal((await f.scheduler.dispatch({ ...request, input: { ...input, checkpoint: {
    ...seal, artifactDigest: 'wrong',
  } } }, audit)).kind, 'hold');
  const second = await active(f, await f.scheduler.dispatch(request, audit));
  f.finish(spec);
  assert.equal((await second.done).kind, 'settled');
  assert.deepEqual(f.rows('SELECT cause FROM dispatches ORDER BY seq'), [{ cause: 'initial' }, { cause: 'repair' }]);
  assert.deepEqual(f.reopen().view().activeJobs, []);
});

test('an integrated status-only warning outlives clock skew; numeric credit still fails closed', async t => {
  const f = await setup(t, { capacity: 3 });
  const witness = f.client({ clock: { now: () => 101 } });
  witness.observe({ observation: { ...f.c.samples[0]!, poolId: other, observedAt: 101, sequence: 2 },
    remaining: 7, source: 'official' });
  f.a.samples[0] = { ...f.a.samples[0]!, sequence: 2, status: 'limited', resetsAt: 130, observedAt: 100 };
  await f.accounts.refresh(f.a.plan.route, f.a.agent);
  assert.equal((await f.scheduler.dispatch(f.a.ticket, audit)).kind, 'hold');
  assert.throws(() => f.scheduler.observe({ observation: f.b.samples[0]!, remaining: 10, source: 'official' }), /quota_clock/);
  assert.deepEqual(f.rows("SELECT high FROM control"), [{ high: 101 }]);
  f.setNow(101);
  assert.equal((await f.reopen().dispatch(f.b.ticket, audit)).kind, 'hold');
  empty(f);
});

test('a busy lane in one scheduling wave cannot block a ready independent pool', async t => {
  const f = await setup(t);
  const [first, other] = await admissionFor(f.path)(f.a.repo, () =>
    f.scheduler.step([f.a.ticket, f.c.ticket], audit));
  assert.equal(first?.kind, 'hold');
  assert.equal(first.reason, 'contention');
  const second = await active(f, other!);
  f.finish(f.c.plan);
  assert.equal((await second.done).kind, 'settled');
});

test('an unrelated descendant of an old backup cannot hide an intervening disable', async t => {
  const f = await setup(t);
  const file = f.path + '.fork';
  const { position } = await f.scheduler.backup(file);
  await f.scheduler.control(f.a.repo, 'disable', audit);
  const disabled = f.scheduler.position();
  const copy = new Scheduler(file, position, f.policy, f.services);
  try {
    await copy.control(f.b.repo, 'pause', audit);
    await copy.control(f.b.repo, 'resume', audit);
    assert.ok(copy.position().revision > disabled.revision);
  } finally { copy.close(); }
  assert.throws(() => new Scheduler(file, disabled, f.policy, f.services), /scheduler_rollback/);
});

test('synthetic local routes share a single machine slot without external Account or quota calls', async t => {
  const f = await setup(t);
  const capacityId = id<'machineCapacity'>(955);
  const { machineId } = f.policy;
  const backend = { kind: 'local' as const, capacityId, modelDigest: 'sha256:fixture', effectiveContextTokens: 8192 };
  const entries = f.entries.map(item => {
    const route = { ...item.plan.route, backend };
    const profile = { ...item.profile, routes: [{ id: 'primary', route }] };
    const spec = { ...item.plan, route };
    const runtime = { ...item.runtime, provider: { ...item.runtime.provider, kind: 'local' as const },
      capabilities: item.runtime.capabilities.map(value => ({ ...value, route })),
      local: { kind: 'local' as const, modelDigest: backend.modelDigest, effectiveContextTokens: 8192,
        localOnlyVerified: true,
        machine: { id: capacityId, revision: 1, machineId, status: 'available' as const, localInferenceSlots: 1 } } };
    return { ...item, profile, runtime, ticket: { ...item.ticket, spec } };
  });
  const projects = new ProjectRegistry(entries.map(entry => entry.profile), {
    read: project => entries.find(entry => entry.task.projectId === project)?.observation ?? null,
  }, f.clock);
  for (const entry of entries) projects.register(entry.project);
  const policy = { ...f.policy, quota: null };
  const services = { ...f.services, projects, accounts: { forDispatch() { throw new Error('remote_forbidden'); } },
    runtime: (spec: Ticket['spec']) => entries.find(entry => entry.task.projectId === spec.scope.projectId)?.runtime ?? null };
  const path = f.path + '.local';
  const scheduler = new Scheduler(path, 'create', policy, services);
  try {
    for (const entry of entries) await scheduler.control(entry.repo, 'resume', audit);
    await scheduler.setPaused(false, audit);
    const a = await active(f, await scheduler.dispatch(entries[0]!.ticket, audit));
    assert.deepEqual(await scheduler.dispatch(entries[1]!.ticket, audit), { kind: 'hold', reason: 'machine_capacity' });
    f.finish(f.a.plan);
    assert.equal((await a.done).kind, 'settled');
    const b = await active(f, await scheduler.dispatch(entries[1]!.ticket, audit));
    f.finish(f.b.plan);
    assert.equal((await b.done).kind, 'settled');
    assert.deepEqual(query(path, 'SELECT * FROM holds'), []);
    new Scheduler(path, scheduler.position(), policy, services).close();
  } finally { scheduler.close(); }
});

test('a provisional lower count cannot fund a stale sibling or be silently increased on the same sequence', async t => {
  const f = await setup(t, { capacity: 3 });
  const current = await active(f, await f.scheduler.dispatch(f.a.ticket, audit));
  f.client({ clock: { now: () => 101 } }).observe({
    observation: { ...f.c.samples[0]!, sequence: 2, observedAt: 101 }, source: 'official', remaining: 4,
  });
  const lower = { ...f.a.samples[0]!, sequence: 2, observedAt: 100 };
  assert.throws(() => f.scheduler.observe({ observation: lower, remaining: 1, source: 'official' }), /quota_clock/);
  f.setNow(101);
  assert.equal((await f.client().dispatch(f.b.ticket, audit)).kind, 'hold');
  f.b.samples[0] = lower;
  await f.accounts.refresh(f.b.plan.route, f.b.agent);
  assert.equal((await f.scheduler.dispatch(f.b.ticket, audit)).kind, 'hold');
  assert.equal(f.scheduler.observe({ observation: lower, remaining: 3, source: 'official' }), false);
  assert.equal((await f.client().dispatch(f.b.ticket, audit)).kind, 'hold');
  assert.equal(f.controls.spawn, 1);
  f.finish(f.a.plan);
  assert.equal((await current.done).kind, 'settled');
  f.b.samples[0] = { ...lower, sequence: 3, observedAt: 101 };
  await f.accounts.refresh(f.b.plan.route, f.b.agent);
  f.reopen().observe({ observation: f.b.samples[0], remaining: 3, source: 'official' });
  const sibling = await active(f, await f.scheduler.dispatch(f.b.ticket, audit));
  f.finish(f.b.plan);
  assert.equal((await sibling.done).kind, 'settled');
});

test('unrelated writes on every authority read do not consume the one-shot permit', async t => {
  const f = await setup(t);
  const otherClient = f.client();
  let sequence = 1;
  const original = DatabaseSync.prototype.exec;
  let inside = () => true;
  t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
    original.call(this, sql);
    if (sql === 'BEGIN IMMEDIATE' && this.prepare('PRAGMA application_id').get()?.application_id === 36001) {
      inside = () => this.isTransaction;
    }
  });
  const target = f.client({ runtime(spec) {
    if (!inside() && f.rows('SELECT 1 FROM launches').length) {
      otherClient.observe({ observation: { ...f.c.samples[0]!, sequence: ++sequence, observedAt: 100 },
        source: 'official', remaining: 4 });
    }
    return f.services.runtime(spec);
  } });
  const one = await active(f, await target.dispatch(f.a.ticket, audit));
  assert.ok(sequence >= 5);
  assert.equal(f.controls.spawn, 1);
  assert.equal(f.controls.activate, 1);
  f.finish(f.a.plan);
  assert.equal((await one.done).kind, 'settled');
});
