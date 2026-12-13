import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { deferred, fakeRun } from '../src/v2/fakes.ts';
import { settleOwnedLaunch } from '../src/v2/execution-ownership/coordinator.ts';
import { supervisorChecks } from '../src/v2/supervisor/delivery.ts';
import { macOSHost, classifyTree } from '../src/v2/supervisor/macos.ts';
import type { ProcessHost, Reconciler, WorkerHandle } from '../src/v2/supervisor/ports.ts';
import { WorkerSupervisor } from '../src/v2/supervisor/supervisor.ts';
import { observeHeartbeat, Telemetry } from '../src/v2/supervisor/telemetry.ts';
import { complete, gateValue, header, ownedFixture, reserveNext, savedSession } from './fixtures/owned.ts';
import { temporaryJournal } from './fixtures/supervisor-journal.ts';

const input = { kind: 'fresh', prompt: 'synthetic' } as const;
const done = complete({ kind: 'interrupted' });
const clock = { now: () => 110 };

async function setup(t: TestContext, mode: 'wait' | 'tree' | 'short' = 'wait') {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-'));
  const path = join(dir, 'journal');
  const worker = join(dir, 'worker.cjs');
  const { journal, faults } = temporaryJournal(path);
  const f = ownedFixture(t, false, checks => supervisorChecks(checks, journal));
  const handles: WorkerHandle[] = [];
  const external: Reconciler = { verify: async record => record.decision?.kind === 'revoked' ? 'no_effects'
    : record.decision?.kind === 'spent' && record.decision.death ? 'terminated_and_reconciled' : 'unknown' };
  writeFileSync(worker, `
    if (process.env.PATH || require('node:fs').existsSync(process.env.HOME + '/journal') &&
      (() => { try { require('node:fs').readFileSync(process.env.HOME + '/journal'); return true; } catch { return false; } })()) process.exit(2);
    if ('${mode}' === 'tree') {
      require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{}, 1200)'], {stdio:'ignore'}).unref();
    }
    console.log('ready');
    setTimeout(() => process.exit(0), '${mode}' === 'wait' ? 5000 : 80);
  `);
  const host = await macOSHost(worker, dir, async (io, spec) => {
    for await (const line of io.output) {
      if (String(line).trim() === 'ready') return { effectiveRoute: spec.route, run: fakeRun().run };
    }
    throw new Error('no_ack');
  });
  t.after(async () => {
    for (const handle of handles) {
      try { host.requestStop(handle.identity); } catch { /* exited */ }
      await handle.exited;
      for (let i = 0; i < 70; i++) {
        if ((await host.inspect(handle.identity, handle.identity)).status === 'empty') break;
        await sleep(40);
      }
      assert.equal((await host.inspect(handle.identity, handle.identity)).status, 'empty');
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const tracked: ProcessHost = { ...host, spawn(...args) {
    const handle = host.spawn(...args);
    handles.push(handle);
    return handle;
  } };
  const services = { deps: f.deps, host: tracked, external, journal, clock };
  const supervisor = new WorkerSupervisor(services);
  const restart = async () => new WorkerSupervisor({ ...services, journal: temporaryJournal(path).journal,
    host: await macOSHost(worker, dir, async () => { throw new Error('restart_spawn'); }) });
  const start = () => supervisor.start(f.intent, input, f.audit);
  const recover = () => supervisor.recover(f.intent, f.audit);
  const state = async () => (await f.store.readAttempt(f.intent))!.execution;
  const settle = () => gateValueFromPromise(settleOwnedLaunch(f.deps, f.intent, f.audit));
  return { ...f, handles, supervisor, start, restart, journal, faults, tracked, recover, state, settle, external };
}

async function gateValueFromPromise(value: ReturnType<typeof settleOwnedLaunch>) {
  return gateValue(await value);
}

const mac = { skip: process.platform !== 'darwin', timeout: 20000 };

test('macOS: one spawn, Pause drains, restart sees orphan and cannot steal control', mac, async t => {
  const f = await setup(t);
  const { supervisor, intent, audit } = f;
  const results = await Promise.allSettled([f.start(), f.start()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, JSON.stringify(results));
  assert.equal(f.handles.length, 1);
  assert.throws(() => f.handles[0]!.activate(), /activation_denied/);
  assert.equal((await f.state()).reservation.status, 'active');
  assert.equal((await supervisor.drain(intent.repositoryId, f.currentOwner, audit))[0]?.status, 'live');
  const next = await f.restart();
  assert.equal((await next.recover(intent, audit)).status, 'orphan');
  await assert.rejects(next.cancel(intent, audit), /control_lost/);
  await assert.rejects(supervisor.cancel({ ...intent, fence: 'new' }, audit), /launch_binding/);
  assert.equal((await supervisor.heartbeat(intent)).inventory.status, 'live');
  await supervisor.cancel(intent, audit);
  assert.equal((await f.handles[0]!.exited).signal, 'SIGKILL');
  await supervisor.ingest(intent, [done], audit);
  assert.equal((await next.recover(intent, audit)).terminal?.kind, 'exit_confirmed');
  assert.equal((await f.state()).reservation.status, 'released');
  await f.settle();
});

test('macOS: lingering grandchild and unknown external state independently retain reservations', mac, async t => {
  const f = await setup(t, 'tree');
  await f.start();
  await f.handles[0]!.exited;
  await f.supervisor.ingest(f.intent, [done], f.audit);
  assert.equal((await f.recover()).status, 'orphan');
  assert.equal((await f.state()).reservation.status, 'reconciling');
  f.external.verify = async () => 'unknown';
  await sleep(1400);
  assert.equal((await f.recover()).status, 'empty');
  assert.equal((await f.recover()).terminal, undefined);
  f.external.verify = async () => 'terminated_and_reconciled';
  assert.equal((await f.recover()).terminal?.kind, 'exit_confirmed');
  await f.settle();
});

test('macOS: cancellation wins admission before bind, deferred launch cannot follow it', mac, async t => {
  const f = await setup(t);
  const canceled = f.supervisor.cancel(f.intent, f.audit);
  await assert.rejects(f.start());
  assert.equal((await canceled).terminal?.kind, 'never_started_confirmed');
  await f.settle();
  await assert.rejects((await f.restart()).start(f.intent, input, f.audit));
  assert.equal(f.handles.length, 0);
});

for (const boundary of ['before spend', 'after spend', 'after spawn', 'lost pid commit', 'before first event'] as const) {
  test('fault: ' + boundary + ' cannot issue a second launch', mac, async t => {
    const f = await setup(t, 'short');
    const fail = () => { throw new Error('stopped'); };
    if (boundary === 'before spend') f.faults.before = fail;
    if (boundary === 'after spend') f.faults.after = fail;
    if (boundary === 'after spawn' || boundary === 'lost pid commit') {
      f.faults[boundary === 'after spawn' ? 'before' : 'after'] = row => {
        if (row.decision?.kind === 'spent' && row.decision.process) fail();
      };
    }
    if (boundary === 'before first event') {
      let count = 0;
      f.store.afterCommit = async () => { if (++count === 2) fail(); };
    }
    await assert.rejects(f.start(), /stopped/);
    f.faults.before = f.faults.after = f.store.afterCommit = undefined;
    const restarted = await f.restart();
    await assert.rejects(restarted.start(f.intent, input, f.audit));
    assert.equal(f.handles.length, boundary.endsWith('spend') ? 0 : 1);
    if (f.handles.length) await f.handles[0]!.exited;
    const result = await restarted.recover(f.intent, f.audit);
    assert.notEqual((await f.state()).reservation.status, 'released');
    if (boundary === 'before first event') {
      assert.deepEqual((await f.state()).launchReports, [f.started]);
      assert.deepEqual(result.pending, []);
      await restarted.ingest(f.intent, [done], f.audit);
      await f.settle();
    } else {
      assert.equal(result.terminal, undefined);
      if (boundary !== 'before spend') await assert.rejects(restarted.cancel(f.intent, f.audit));
    }
  });
}

test('macOS: stalled acknowledgement leaves admission free for Pause and Cancel', mac, async t => {
  const f = await setup(t);
  const original = f.tracked.spawn;
  const ready = deferred<void>();
  const resume = deferred<void>();
  f.tracked.spawn = (...args) => {
    const handle = original(...args);
    return { ...handle, acknowledged: handle.acknowledged.then(async value => {
      ready.resolve();
      await resume.promise;
      return value;
    }) };
  };
  const pending = f.start();
  await ready.promise;
  gateValue(await f.supervisor.pause(f.intent.repositoryId, f.currentOwner));
  await f.supervisor.cancel(f.intent, f.audit);
  resume.resolve();
  await pending;
  assert.notEqual((await f.state()).reservation.status, 'active');
  assert.equal((await f.handles[0]!.exited).signal, 'SIGKILL');
  assert.equal(f.handles.length, 1);
});

test('process inventory distinguishes reuse, group escape and lost parent', () => {
  const identity = { pid: 30, group: 30, nonce: 'a', supervisor: 'b', boot: 'c' };
  const leader = { pid: 30, group: 30, parent: 1 };
  assert.equal(classifyTree([leader], identity, false, true).status, 'reused');
  assert.equal(classifyTree([{ ...leader, group: 1 }], identity, true, true).status, 'reused');
  assert.deepEqual(classifyTree([leader, { pid: 31, group: 31, parent: 30 }], identity, true, true),
    { status: 'orphan', members: [30, 31] });
  assert.equal(classifyTree([{ ...leader, pid: 44 }], identity, false, false).status, 'orphan');
});

test('macOS: stale boot, wrong nonce, telemetry coalescing and post-read clock', mac, async t => {
  const f = await setup(t);
  await f.start();
  const sample = await f.supervisor.heartbeat(f.intent);
  const identity = sample.process;
  const reused = { ...identity, nonce: 'different' };
  assert.equal((await f.tracked.inspect(reused, reused)).status, 'reused');
  assert.throws(() => f.tracked.requestStop(reused));
  assert.equal((await f.tracked.inspect({ ...identity, boot: 'different' }, identity)).status, 'unknown');
  let now = 109;
  const read = async () => { now = 110; return sample; };
  assert.deepEqual(await observeHeartbeat(read, f.intent, identity, { now: () => now }, 10), sample);
  assert.equal(await observeHeartbeat(async () => ({ ...sample, at: 111 }), f.intent, identity, clock, 10), null);
  const writer = new Telemetry();
  const wait = deferred<void>();
  const flushing = deferred<void>();
  const first = writer.tick(read, async () => { flushing.resolve(); await wait.promise; });
  await flushing.promise;
  for (let i = 0; i < 50; i++) assert.equal(await writer.tick(read, async () => assert.fail()), false);
  wait.resolve();
  assert.equal(await first, true);
  assert.equal(await writer.tick(read, async () => {}), true);
});

test('macOS: mixed batch, gap, all four events, restart and exact replay', mac, async t => {
  const f = await setup(t, 'short');
  await f.start();
  const progress = { ...header, kind: 'progress', messageRef: 'ref' } as const;
  const session = { ...header, kind: 'session', sequence: 2, session: { ...savedSession, status: 'active' } } as const;
  const quota = { ...header, kind: 'quota', sequence: 3, observation: f.goodFacts.backend.observations[0]! } as const;
  const completion = complete({ kind: 'interrupted' }, 4);
  const batch = [{ ...progress, version: 2 as 1 }, completion, progress, session, quota];
  assert.equal((await f.supervisor.ingest(f.intent, batch, f.audit)).length, 2);
  const next = await f.restart();
  assert.equal((await next.replay(f.intent, f.audit)).length, 1);
  await next.ingest(f.intent, batch.slice(1), f.audit);
  assert.deepEqual((await f.state()).events, [progress, session, quota, completion]);
  assert.equal(f.handles.length, 1);
});

for (const transfer of [false, true]) {
  test('late contradictory reports survive Gate hold and history failure, transfer=' + transfer, mac, async t => {
    const f = await setup(t, 'short');
    const { intent, audit, supervisor, gate, store } = f;
    await f.start();
    await f.handles[0]!.exited;
    await supervisor.ingest(intent, [done], audit);
    await f.recover();
    await f.settle();
    const repo = intent.repositoryId;
    const owner = transfer ? f.transfer(f.currentOwner) : f.currentOwner;
    if (transfer) gateValue(gate.resume(repo, owner));
    const next = transfer ? null : await reserveNext(f, (await f.state()).task);
    const nextRun = next?.gateRunId ?? gateValue(gate.reserve(repo, owner));
    if (next) await supervisor.start(next, input, audit);
    const before = await store.read(intent.taskId);
    if (next) assert.equal(before?.execution.reservation.status, 'active');
    store.beforeAttemptCommit = async () => { throw new Error('history lost'); };
    const late = { ...header, kind: 'progress', messageRef: 'late' } as const;
    assert.equal((await supervisor.ingest(intent, [f.canceled, late], audit)).length, 2);
    assert.ok(gateValue(gate.status(repo)).reviewRequired);
    assert.equal((await f.state()).evidenceConflict, undefined);
    store.beforeAttemptCommit = undefined;
    const restarted = await f.restart();
    assert.deepEqual(await restarted.replay(intent, audit), []);
    assert.deepEqual(await restarted.ingest(intent, [f.canceled, late, f.started], audit), []);
    const history = await f.state();
    assert.deepEqual(history.exitReports, [f.exited, f.canceled]);
    assert.deepEqual(history.launchReports, [f.started]);
    assert.deepEqual(history.events, [done, late]);
    assert.equal(history.evidenceConflict, true);
    assert.deepEqual(await store.read(intent.taskId), before);
    assert.equal(gateValue(gate.status(repo)).run?.id, nextRun);
    assert.deepEqual(gate.releaseForLaunch(repo, owner, nextRun), { ok: false, reason: 'manual_reconciliation' });
  });
}


for (const phase of ['spent', 'spawn', 'acknowledged', 'killed']) {
  test('separate supervisor exits abruptly at ' + phase, mac, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'supervisor-abort-'));
    const worker = join(dir, 'worker.cjs');
    const deadline = phase === 'killed' ? 9000 : 1800;
    writeFileSync(worker, `console.log('ready'); setTimeout(() => process.exit(0), ${deadline});`);
    const host = await macOSHost(worker, dir, async () => { throw new Error('reissued'); });
    const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/supervisor-crash.ts', import.meta.url)), dir, phase],
      { env: { HOME: dir, TMPDIR: dir }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 10000 });
    const code = await new Promise<number | string | null>((resolve, reject) => {
      child.once('exit', (value, signal) => resolve(signal ?? value));
      child.once('error', reject);
    });
    const { journal } = temporaryJournal(join(dir, 'journal'));
    const intent = journal.unresolved('101')[0]!;
    const decision = intent && journal.read(intent)?.decision;
    t.after(async () => {
      if (decision?.kind === 'spent' && decision.process) {
        for (let i = 0; i < 100; i++) {
          if ((await host.inspect(decision.key, decision.process)).status === 'empty') break;
          await sleep(50);
        }
        assert.equal((await host.inspect(decision.key, decision.process)).status, 'empty');
      }
      rmSync(dir, { recursive: true, force: true });
    });
    assert.equal(code, phase === 'killed' ? 'SIGKILL' : 71);
    assert.ok(decision?.kind === 'spent');
    const f = ownedFixture(t);
    const supervisor = new WorkerSupervisor({ deps: f.deps, journal, host, clock, external: { verify: async () => 'unknown' } });
    const outcome = await supervisor.recover(intent, f.audit);
    if (phase === 'spent') assert.equal(decision.process, undefined);
    else assert.ok(decision.process);
    if (phase === 'acknowledged') assert.equal(outcome.status, 'orphan');
    assert.equal(outcome.terminal, undefined);
    await assert.rejects(supervisor.start(intent, input, f.audit), /journal_pending/);
  });
}

for (const order of ['together', 'cancel-first', 'complete-first']) {
  test('before Gate permission: cancellation and completion ' + order, mac, async t => {
    const f = await setup(t);
    const { supervisor, intent, audit } = f;
    if (order === 'complete-first') await supervisor.ingest(intent, [done], audit);
    if (order === 'together') {
      f.external.verify = async () => 'unknown';
      await supervisor.cancel(intent, audit);
      await supervisor.ingest(intent, [f.canceled, done], audit);
      f.external.verify = async () => 'no_effects';
      await supervisor.recover(intent, audit);
    } else {
      await supervisor.cancel(intent, audit);
    }
    await supervisor.ingest(intent, [done, f.canceled, done], audit);
    const next = await f.restart();
    assert.deepEqual(await next.replay(intent, audit), []);
    const history = await f.state();
    assert.equal(history.evidenceConflict, true);
    assert.deepEqual(history.events, [done]);
    assert.deepEqual(history.exitReports, [f.canceled]);
    await assert.rejects(f.start());
    assert.equal(f.handles.length, 0);
  });
}

test('completion can precede progress while a slow commit applies backpressure', mac, async t => {
  const f = await setup(t, 'short');
  await f.start();
  const wait = deferred<void>();
  const writing = deferred<void>();
  let reads = 0;
  f.store.beforeCommit = async () => { writing.resolve(); await wait.promise; };
  const events = async function* () {
    for (const sequence of [1, 2]) {
      reads++;
      yield { ...header, kind: 'progress', sequence, messageRef: 'm' } as const;
    }
  };
  const run = { events: events(), completion: Promise.resolve(complete({ kind: 'interrupted' }, 3)) };
  const consuming = f.supervisor.consume(f.intent, run, f.audit);
  await writing.promise;
  assert.equal(reads, 1);
  wait.resolve();
  assert.deepEqual(await consuming, []);
  assert.equal((await f.state()).attempt.lastSequence, 3);
});


test('macOS: watch cannot promote an imported exit while a matching process lives', mac, async t => {
  const f = await setup(t);
  await f.start();
  const signal = new AbortController();
  const stream = f.supervisor.watch(f.intent, f.audit, 10, signal.signal);
  const first = await stream.next();
  assert.ok(!first.done);
  assert.equal(first.value.inventory.status, 'live');
  assert.equal((await f.supervisor.ingest(f.intent, [done, f.exited], f.audit)).length, 1);
  assert.equal((await f.state()).exitEvidence, undefined);
  await f.supervisor.cancel(f.intent, f.audit);
  await f.handles[0]!.exited;
  const last = await stream.next();
  assert.ok(!last.done);
  assert.equal(last.value.inventory.status, 'empty');
  assert.equal((await stream.next()).done, true);
  assert.equal((await f.state()).reservation.status, 'released');
  assert.deepEqual((await f.state()).exitReports, [f.exited]);
  await f.settle();
});

test('macOS: irreversible revocation survives lost commit response and blocks a delayed permit', mac, async t => {
  const f = await setup(t);
  f.faults.after = () => { throw new Error('lost'); };
  await assert.rejects(f.supervisor.cancel(f.intent, f.audit), /lost/);
  f.faults.after = undefined;
  const next = await f.restart();
  await assert.rejects(next.start(f.intent, input, f.audit), /journal_pending/);
  await assert.rejects(f.start());
  assert.equal((await next.recover(f.intent, f.audit)).terminal?.kind, 'never_started_confirmed');
  assert.equal(f.handles.length, 0);
  await f.settle();
});

test('macOS: unacknowledged late event blocks v1 even before the manual hold commits', mac, async t => {
  const f = await setup(t);
  await f.supervisor.cancel(f.intent, f.audit);
  await f.settle();
  const repo = f.intent.repositoryId;
  const owner = f.transfer(f.currentOwner);
  gateValue(f.gate.resume(repo, owner));
  f.db.faults.beforeCommit = () => { throw new Error('hold failed'); };
  assert.equal((await f.supervisor.ingest(f.intent, [done], f.audit)).length, 1);
  f.db.faults.beforeCommit = undefined;
  assert.deepEqual(f.gate.reserve(repo, owner), { ok: false, reason: 'unreconciled' });
  const restarted = await f.restart();
  assert.deepEqual(await restarted.replay(f.intent, f.audit), []);
  assert.deepEqual(f.gate.reserve(repo, owner), { ok: false, reason: 'manual_reconciliation' });
  assert.deepEqual((await f.state()).events, [done]);
  assert.deepEqual(f.journal.history(f.intent).map(item => item.report), [f.canceled, done]);
});
