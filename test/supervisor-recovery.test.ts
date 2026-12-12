import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { settleOwnedLaunch } from '../src/v2/execution-ownership/coordinator.ts';
import { fakeRun } from '../src/v2/fakes.ts';
import { supervisorChecks } from '../src/v2/supervisor/delivery.ts';
import type { ProcessHost, Reconciler } from '../src/v2/supervisor/ports.ts';
import { SQLiteSupervisorJournal } from '../src/v2/supervisor/sqlite-journal.ts';
import { LaunchDeliveryError, nonReentrant, WorkerSupervisor } from '../src/v2/supervisor/supervisor.ts';
import { checkpoint, complete, gateValue, header, ownedFixture } from './fixtures/owned.ts';

const progress = (sequence: number) => ({ ...header, kind: 'progress', messageRef: 'ref', sequence } as const);
const input = { kind: 'fresh', prompt: 'fixture' } as const;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'journal-'));
  const path = join(dir, 'evidence.db');
  assert.throws(() => new SQLiteSupervisorJournal(path));
  const journal = new SQLiteSupervisorJournal(path, 'create');
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const f = ownedFixture(t, false, checks => supervisorChecks(checks, journal));
  const agent = fakeRun([progress(2), progress(1)]);
  agent.complete(null);
  const launches: string[] = [];
  const host: ProcessHost = {
    boot: 'boot',
    spawn(key, spec) {
      launches.push(key.nonce);
      return { identity: { ...key, pid: 10, group: 10 }, activate() {}, abandon() {},
        exited: Promise.resolve({ code: 0, signal: null }),
        acknowledged: Promise.resolve({ effectiveRoute: spec.route, run: agent.run }) };
    },
    inspect: async () => ({ status: 'empty', members: [] }),
    requestStop: () => assert.fail(),
  };
  const external: Reconciler = { verify: async record => record.decision?.kind === 'revoked'
    ? 'no_effects' : 'terminated_and_reconciled' };
  const deps = { ...f.deps, withAdmission: nonReentrant(f.deps.withAdmission) };
  const services = { deps, journal, host, external, clock: { now: () => 110 } };
  const supervisor = new WorkerSupervisor(services);
  const start = () => supervisor.start(f.intent, input, f.audit);
  const state = async () => (await f.store.readAttempt(f.intent))!.execution;
  return { ...f, ...services, path, supervisor, start, state, launches };
}

test('queued acknowledgement, out-of-order stream and active retries preserve the running projection', async t => {
  const f = setup(t);
  const { supervisor, intent, audit, journal } = f;
  const run = await f.start();
  assert.deepEqual(await supervisor.consume(intent, run, audit), []);
  await supervisor.ingest(intent, [f.started, progress(2)], audit);
  assert.equal((await f.state()).reservation.status, 'active');
  assert.deepEqual((await f.state()).events, [progress(1), progress(2)]);
  assert.deepEqual(journal.history(intent).map(item => item.report), [f.started, progress(2), progress(1), f.started, progress(2)]);
  await assert.rejects(f.deps.withAdmission(intent.repositoryId, () => supervisor.pause(intent.repositoryId, f.currentOwner)),
    /admission_reentry/);
  await assert.rejects(f.start());
  assert.equal(f.launches.length, 1);
});

test('candidate seal survives completion before exit, restart and ACK', async t => {
  const f = setup(t);
  const { intent, audit, journal } = f;
  await f.start();
  const candidate = complete({ kind: 'candidate', checkpointId: checkpoint.id });
  assert.equal((await f.supervisor.ingest(intent, [candidate], audit, checkpoint)).length, 1);
  const second = new SQLiteSupervisorJournal(f.path);
  try {
    const next = new WorkerSupervisor({ ...f, journal: second });
    assert.deepEqual((await next.recover(intent, audit)).pending, []);
    assert.equal((await f.state()).task.checkpointId, checkpoint.id);
    gateValue(await settleOwnedLaunch(f.deps, intent, audit));
    assert.deepEqual(journal.unresolved(intent.repositoryId), []);
  } finally { second.close(); }
});

test('ambiguous launch projection preserves the run and does not launch again', async t => {
  const f = setup(t);
  let calls = 0;
  f.store.afterCommit = async () => { if (++calls === 2) throw new Error('lost'); };
  const error = await f.start().catch((cause: unknown) => cause);
  assert.ok(error instanceof LaunchDeliveryError);
  assert.deepEqual(await error.recovery, []);
  assert.equal((await f.state()).reservation.status, 'active');
  assert.equal((await f.state()).events?.length, 2);
  assert.equal(f.launches.length, 1);
});

test('unencodable batch member cannot erase valid siblings or same-sequence conflict', async t => {
  const f = setup(t);
  await f.start();
  const other = { ...progress(1), messageRef: 'other' };
  const invalid = { ...progress(2), bad: () => {} };
  await assert.rejects(f.supervisor.ingest(f.intent, [progress(1), invalid, other, progress(2)], f.audit), /batch_incomplete/);
  assert.deepEqual((await f.state()).events, [progress(1), other, progress(2)]);
  assert.equal((await f.state()).evidenceConflict, true);
});

test('journal rejects async writes, ID collisions and terminal without delivery', t => {
  const { journal, intent, canceled } = setup(t);
  const state = { intent, decision: { kind: 'revoked' } } as const;
  const item = { id: 'one', report: canceled, observedAt: 110 };
  assert.throws(() => journal.transaction(intent, async tx => tx.save(state)), /async_transaction/);
  assert.equal(journal.read(intent), null);
  journal.transaction(intent, tx => tx.save(state));
  assert.throws(() => journal.transaction(intent, tx => tx.save({ ...state, terminal: canceled })), /terminal_delivery/);
  assert.deepEqual(journal.byRun(intent.repositoryId, intent.gateRunId), state);
  journal.transaction(intent, tx => { tx.save({ ...state, terminal: canceled }); tx.append(item); });
  journal.transaction(intent, tx => tx.append(item));
  assert.throws(() => journal.transaction(intent, tx => tx.append({ ...item, observedAt: 111 })), /journal_id/);
  assert.throws(() => journal.transaction(intent, tx => tx.save(state)), /journal_binding/);
  assert.throws(() => journal.read({ ...intent, fence: 'other' }), /journal_binding/);
  assert.deepEqual(journal.pending(intent), [item]);
});

test('separate writers race spent against revoked, retain deliveries through SIGKILL', async t => {
  const { journal, intent, path } = setup(t);
  const module = new URL('../src/v2/supervisor/sqlite-journal.ts', import.meta.url).href;
  const script = `
    import { SQLiteSupervisorJournal } from '${module}';
    const [path, value, id] = process.argv.slice(1);
    const journal = new SQLiteSupervisorJournal(path);
    const intent = JSON.parse(value);
    journal.transaction(intent, tx => {
      if (!tx.current.decision) {
        tx.save({intent, decision: Number(id)%2 ? {kind:'revoked'} :
          {kind:'spent', key:{supervisor:id, nonce:id, boot:'boot'}}});
        console.log('won');
      }
      tx.append({id, report:${JSON.stringify(progress(1))}, observedAt:110});
    });
    if (id === 'kill') journal.transaction(intent, tx => {
      tx.acknowledge(id);
      process.kill(process.pid,'SIGKILL');
    });
    journal.close();
  `;
  const writer = (id: string) => promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script, path, JSON.stringify(intent), id], { timeout: 10000, env: { HOME: tmpdir() } });
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => writer(String(i))));
  assert.equal(results.filter(row => row.stdout.includes('won')).length, 1);
  await assert.rejects(writer('kill'), { signal: 'SIGKILL' });
  assert.equal(journal.pending(intent).length, 7);
});

test('spent without PID requires independent fencing of delayed bootstrap', async t => {
  const f = setup(t);
  f.host.spawn = () => { throw new Error('spawn_lost'); };
  await assert.rejects(f.start(), /spawn_lost/);
  const recover = () => f.supervisor.recover(f.intent, f.audit);
  assert.equal((await recover()).terminal, undefined);
  f.external.verify = async () => 'bootstrap_fenced_no_effects';
  assert.equal((await recover()).terminal?.kind, 'never_started_confirmed');
  gateValue(await settleOwnedLaunch(f.deps, f.intent, f.audit));
  await assert.rejects(f.start());
});

for (const phase of ['domain', 'gate', 'disable'] as const) {
  test('interrupted authorization: ' + phase + ' permits explicit cancellation only', async t => {
    const f = setup(t);
    if (phase === 'gate') {
      const release = f.gate.releaseV2ForLaunch.bind(f.gate);
      f.gate.releaseV2ForLaunch = async (...args) => {
        gateValue(await release(...args));
        throw new Error('response_lost');
      };
    } else {
      f.store.afterCommit = async () => {
        f.store.afterCommit = undefined;
        if (phase === 'domain') throw new Error('response_lost');
        f.updateFacts({ ...f.goodFacts, projectEnabled: false });
      };
    }
    await assert.rejects(f.start());
    await assert.rejects(f.start());
    assert.equal(f.launches.length, 0);
    assert.equal((await f.supervisor.cancel(f.intent, f.audit)).terminal?.kind, 'never_started_confirmed');
    gateValue(await settleOwnedLaunch(f.deps, f.intent, f.audit));
  });
}

test('incremental journal writes and acknowledgements retain the full stream', t => {
  const { journal, intent } = setup(t);
  const start = performance.now();
  for (let i = 1; i <= 500; i++) {
    journal.transaction(intent, tx => tx.append({ id: String(i), report: progress(i), observedAt: 110 }));
    journal.transaction(intent, tx => tx.acknowledge(String(i)));
  }
  t.diagnostic('500 append + 500 ACK ms: ' + (performance.now() - start).toFixed(1));
  assert.equal(journal.history(intent).length, 500);
  assert.deepEqual(journal.pending(intent), []);
});

test('lost inbox ACK is retried with the same ID and projection', async t => {
  const f = setup(t);
  const received: string[] = [];
  let lost = true;
  const inbox = {
    receive(item: { id: string }) { received.push(item.id); },
    processed() { if (lost) { lost = false; throw new Error('processed_lost'); } },
  };
  const supervisor = new WorkerSupervisor({ ...f, deps: { ...f.deps, inbox } });
  const result = await supervisor.start(f.intent, input, f.audit).catch((error: unknown) => error);
  assert.ok(result instanceof LaunchDeliveryError);
  assert.deepEqual(await result.recovery, []);
  assert.equal(received.filter(id => id === received[0]).length, 2);
  assert.deepEqual((await f.state()).launchReports, [f.started]);
  assert.equal(f.launches.length, 1);
});

test('invalid stream cannot forge a receipt or discard a later progress event', async t => {
  const f = setup(t);
  await f.start();
  const events = async function* () {
    let reads = 0;
    yield { ...f.exited, get kind() { return ++reads === 1 ? 'progress' : 'exit_confirmed'; } } as never;
    yield { ...progress(1), invalid: 1n };
    yield { ...progress(1), invalid: () => {} };
    yield f.exited as never;
    yield complete({ kind: 'interrupted' }) as never;
    yield progress(1);
  };
  await assert.rejects(f.supervisor.consume(f.intent, {
    events: events(), completion: Promise.resolve(null),
  }, f.audit), /agent_stream/);
  assert.deepEqual((await f.state()).events, [progress(1)]);
  assert.equal((await f.state()).exitEvidence, undefined);
  assert.deepEqual(f.journal.history(f.intent).map(item => item.report), [f.started, progress(1)]);
});

test('watch binds input before first next and does not trust mutated samples', async t => {
  const f = setup(t);
  await f.start();
  const controller = new AbortController();
  const changed = { ...f.intent };
  const watch = f.supervisor.watch(changed, f.audit, 1, controller.signal);
  changed.fence = 'changed';
  const sample = await watch.next();
  assert.ok(!sample.done);
  assert.equal(sample.value.intent.fence, f.intent.fence);
  Object.assign(sample.value.inventory, { status: 'live' });
  assert.equal((await watch.next()).done, true);
  assert.equal(f.journal.read(f.intent)?.terminal?.kind, 'exit_confirmed');
});

test('lost Agent ACK cannot promote an imported cancellation ahead of local termination', async t => {
  const f = setup(t);
  const spawn = f.host.spawn;
  f.host.spawn = (...args) => ({ ...spawn(...args), acknowledged: Promise.reject(new Error('lost_ack')) });
  await assert.rejects(f.start(), /lost_ack/);
  const { supervisor, intent, audit } = f;
  assert.equal((await supervisor.ingest(intent, [f.canceled], audit)).length, 1);
  assert.deepEqual((await supervisor.recover(intent, audit)).pending, []);
  const execution = await f.state();
  assert.equal(execution.evidenceConflict, true);
  assert.deepEqual(execution.exitReports, [f.exited, f.canceled]);
  assert.equal(execution.reservation.status, 'reconciling');
  assert.deepEqual(f.journal.history(intent).map(item => item.report), [f.canceled, f.exited]);
});

test('unbound cancellation and unexpected exit retain both reports and hold the slot', async t => {
  const f = setup(t);
  const { supervisor, intent, audit } = f;
  assert.equal((await supervisor.ingest(intent, [f.exited], audit)).length, 1);
  assert.deepEqual((await supervisor.cancel(intent, audit)).pending, []);
  const execution = await f.state();
  assert.equal(execution.evidenceConflict, true);
  assert.equal(execution.exitReports?.length, 2);
  assert.notEqual(execution.reservation.status, 'released');
});
