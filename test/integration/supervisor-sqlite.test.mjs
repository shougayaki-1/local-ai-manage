// #49 x #48 (fa24a28) integration only. Replays review #7654447616 with real stores.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { settleOwnedLaunch } from '../../src/v2/execution-ownership/coordinator.ts';
import { OwnershipGate } from '../../src/v2/execution-ownership/gate.ts';
import { fakeRun } from '../../src/v2/fakes.ts';
import { admissionFor } from '../../src/v2/sqlite/database.ts';
import { SQLiteExecutionStore } from '../../src/v2/sqlite/store.ts';
import { supervisorChecks } from '../../src/v2/supervisor/delivery.ts';
import { SQLiteSupervisorJournal } from '../../src/v2/supervisor/sqlite-journal.ts';
import { nonReentrant, WorkerSupervisor } from '../../src/v2/supervisor/supervisor.ts';
import { fixtureChecks } from '../fixtures/execution-ownership.ts';
import { checkpoint, complete, gateValue, header, id, ownedFixture, reserveNext } from '../fixtures/owned.ts';

const input = { kind: 'fresh', prompt: 'fixture' };
const interrupted = complete({ kind: 'interrupted' });
const candidate = complete({ kind: 'candidate', checkpointId: checkpoint.id });

function connect(f, mode = 'open') {
  const { domainPath, journalPath, launches, goodFacts, execution, intent } = f;
  const store = new SQLiteExecutionStore(domainPath);
  const journal = new SQLiteSupervisorJournal(journalPath, mode);
  const checks = fixtureChecks();
  const gate = new OwnershipGate(store.ledger, supervisorChecks(checks.checks, journal));
  const deps = { store, inbox: store, gate, withAdmission: nonReentrant(admissionFor(domainPath)),
    repositoryIdFor: project => project === execution.task.projectId ? intent.repositoryId : null,
    dispatchFacts: () => goodFacts };
  const host = {
    boot: 'boot',
    spawn(key, spec) {
      launches.push(key.nonce);
      const agent = fakeRun();
      agent.complete(null);
      return { identity: { ...key, pid: 10, group: 10 }, activate() {}, abandon() {},
        exited: Promise.resolve({ code: 0, signal: null }),
        acknowledged: Promise.resolve({ effectiveRoute: spec.route, run: agent.run }) };
    },
    inspect: async () => ({ status: 'empty', members: [] }),
    requestStop: () => assert.fail(),
  };
  const external = { verify: async record => record.decision?.kind === 'revoked'
    ? 'no_effects' : 'terminated_and_reconciled' };
  const supervisor = new WorkerSupervisor({ deps, journal, host, external, clock: { now: () => 110 } });
  Object.assign(f, { store, journal, gate, deps, supervisor, checks, external });
}

function close(f) {
  f.store.close();
  f.journal.close();
}

async function setup(t) {
  // Reuse only the input facts, never the fixture's in-memory ports.
  const { execution, intent, currentOwner, goodFacts, audit } = ownedFixture(t);
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-sqlite-'));
  const f = { dir, execution, intent, currentOwner, goodFacts, audit, launches: [],
    domainPath: join(dir, 'domain.db'), journalPath: join(dir, 'journal.db') };
  connect(f, 'create');
  t.after(() => { close(f); rmSync(dir, { recursive: true, force: true }); });
  f.store.ledger.initialize(intent.repositoryId, currentOwner);
  gateValue(f.gate.resume(intent.repositoryId, currentOwner));
  intent.gateRunId = gateValue(f.gate.reserve(intent.repositoryId, currentOwner));
  await f.store.commit(0, { revision: 1, execution }, audit);
  return f;
}

async function restore(f) {
  // No writers. Restore an actual logical archive together with the same closed journal.
  const archive = join(f.dir, 'archive');
  const digest = await f.store.backup(archive);
  close(f);
  assert.equal(existsSync(f.journalPath + '-wal'), false);
  const target = join(f.dir, 'restored-journal.db');
  copyFileSync(f.journalPath, target);
  f.journalPath = target;
  f.domainPath = join(f.dir, 'restored-domain.db');
  connect(f);
  await f.store.restore(archive, digest);
}

async function apply(f, report = interrupted, seal = report === candidate ? checkpoint : undefined) {
  const { intent, supervisor, audit } = f;
  await supervisor.start(intent, input, audit);
  await supervisor.ingest(intent, [report], audit, seal);
  await supervisor.recover(intent, audit);
}

async function finish(f) {
  const { deps, intent, audit, supervisor, store, journal } = f;
  const result = await settleOwnedLaunch(deps, intent, audit);
  await supervisor.replay(intent, audit);
  const record = await store.readAttempt(intent);
  const inbox = store.pending();
  const pending = journal.pending(intent);
  let processed;
  if (!result.ok && inbox.length) {
    try { store.processed(inbox[0].id); } catch (error) { processed = error.message; }
  }
  return { domain: record.execution.reservation.status, gate: record.gateRelease,
    settle: result.ok ? 'ok' : result.reason, inbox: inbox.length, journal: pending.length,
    ...(processed && { processed, sameDelivery: pending.some(item => item.id === inbox[0].id) }) };
}

// Each cut is taken only after the actual durable operation returned successfully.
async function inject(f, stage, cut, halt) {
  const { journal, store, supervisor, intent, deps, audit } = f;
  let hit = false;
  const pause = point => {
    if (point === cut) {
      assert.equal(hit, false);
      hit = true;
      halt();
    }
  };
  const transaction = journal.transaction.bind(journal);
  journal.transaction = (binding, action) => {
    let point;
    const result = transaction(binding, tx => action({ ...tx,
      append(item) { tx.append(item); point = 'saved'; },
      acknowledge(key) { tx.acknowledge(key); point = 'acked'; },
    }));
    pause(point);
    return result;
  };
  for (const method of ['receive', 'processed']) {
    const write = store[method].bind(store);
    store[method] = item => { write(item); pause(method); };
  }
  const commit = store.commit.bind(store);
  store.commit = async (...args) => { await commit(...args); pause('applied'); };
  const ledger = store.ledger.transaction.bind(store.ledger);
  store.ledger.transaction = (repo, action) => {
    let cleared;
    const result = ledger(repo, tx => action({ ...tx,
      write(...args) { tx.write(...args); cleared = args[2]; },
    }));
    if (cleared) pause('receipt');
    return result;
  };
  const confirm = store.commitReleasedAttempt.bind(store);
  store.commitReleasedAttempt = async (...args) => {
    await confirm(...args);
    if (args[2] === 'confirmed') pause('confirmed');
  };
  try {
    if (stage === 'completion') await supervisor.ingest(intent, [interrupted], audit);
    else if (stage === 'exit') await supervisor.recover(intent, audit);
    if (!hit) await settleOwnedLaunch(deps, intent, audit);
    if (!hit) await supervisor.replay(intent, audit);
  } catch (error) {
    if (!hit || error.message !== 'response_lost') throw error;
  }
  assert.ok(hit, 'did not reach ' + stage + ':' + cut);
}

// Child runs only the synthetic delivery against its parent's two disposable files.
if (process.argv[2] === '--crash') {
  const { seed, stage, cut } = JSON.parse(readFileSync(0, 'utf8'));
  connect(seed);
  await inject(seed, stage, cut, () => {
    assert.equal(seed.launches.length, 0);
    writeSync(1, cut);
    process.kill(process.pid, 'SIGKILL');
  });
  assert.fail('injected crash did not stop the child');
}

const drained = { domain: 'released', gate: 'confirmed', settle: 'ok', inbox: 0, journal: 0 };
for (const report of [interrupted, candidate]) {
  test('review #7654447616: ' + report.outcome.kind, async t => {
    const f = await setup(t);
    const { intent, audit } = f;
    await apply(f, report);
    const first = await finish(f);
    const history = f.journal.history(intent);
    close(f);
    connect(f);
    const reopened = await finish(f);
    await restore(f);
    const restored = await finish(f);
    t.diagnostic(JSON.stringify({ first, reopened, restored }));
    assert.deepEqual([first, reopened, restored], [drained, drained, drained]);
    assert.deepEqual(f.journal.history(intent), history);
    const { execution } = await f.store.readAttempt(intent);
    assert.deepEqual(execution.events, [report]);
    assert.equal(f.launches.length, 1);
    if (report === candidate) {
      assert.equal(execution.task.checkpointId, checkpoint.id);
      assert.ok(execution.journal.commands.some(c => c.kind === 'settle' && c.checkpoint?.id === checkpoint.id));
    } else {
      const next = await reserveNext(f, execution.task);
      await f.supervisor.start(next, input, audit);
      assert.equal((await f.store.readAttempt(next)).execution.reservation.status, 'active');
      assert.equal(new Set(f.launches).size, 2);
    }
  });
}

async function verifyOnce(f) {
  const { store, journal, intent } = f;
  const changes = store.verify().entries.map(e => e.change);
  const terminals = journal.history(intent).filter(d => d.report.kind === 'exit_confirmed');
  assert.equal(f.launches.length, 1);
  assert.equal(terminals.length, 1);
  assert.equal(changes.filter(c => c.kind === 'gate' && c.cleared).length, 1);
  assert.equal(changes.filter(c => c.kind === 'attempt' && c.confirmed).length, 1);
  assert.equal(changes.filter(c => c.kind === 'processed' && c.id === terminals[0].id).length, 1);
  const { execution } = await store.readAttempt(intent);
  assert.equal(execution.launchReports.length, 1);
  assert.deepEqual(execution.events, [interrupted]);
  assert.deepEqual(execution.exitReports, [terminals[0].report]);
  assert.deepEqual(journal.unresolved(intent.repositoryId), []);
}

for (const stage of ['completion', 'exit', 'verification']) {
  const cuts = ['saved', 'receive', 'applied', ...(stage !== 'completion' ? ['receipt', 'confirmed'] : []), 'processed', 'acked'];
  for (const cut of stage === 'verification' ? ['receive'] : cuts) for (const mode of ['response loss', 'SIGKILL']) {
    test(stage + ' / ' + cut + ' / ' + mode + ' / reopen both DBs', async t => {
      const f = await setup(t);
      const { intent, audit, domainPath, journalPath, execution, goodFacts } = f;
      await f.supervisor.start(intent, input, audit);
      if (stage !== 'completion') await f.supervisor.ingest(intent, [interrupted], audit);
      if (stage === 'verification') await f.supervisor.recover(intent, audit);
      if (mode === 'SIGKILL') {
        close(f);
        const seed = { intent, audit, domainPath, journalPath, execution, goodFacts, launches: [] };
        const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--crash'], {
          input: JSON.stringify({ seed, stage, cut }), encoding: 'utf8', timeout: 20_000,
          cwd: f.dir, env: { HOME: f.dir, TMPDIR: f.dir },
        });
        connect(f);
        assert.equal(child.signal, 'SIGKILL', child.stderr);
        assert.equal(child.stdout, cut);
      } else {
        await inject(f, stage, cut, () => { throw new Error('response_lost'); });
        close(f);
        connect(f);
      }
      const { supervisor, journal, store } = f;
      const record = await store.readAttempt(intent);
      const terminal = stage !== 'completion';
      // A receipt-time envelope check reuses receive, after Domain release.
      const boundary = stage === 'verification' ? 'applied' : cut;
      // ingest resolves an ambiguous append inline by matching the stored delivery.
      const inline = !terminal && mode === 'response loss' && cut === 'saved';
      const reached = step => inline || cuts.indexOf(boundary) >= cuts.indexOf(step);
      const history = journal.history(intent);
      assert.equal(history.at(-1).report.kind, terminal ? 'exit_confirmed' : 'complete');
      assert.equal(journal.pending(intent).length, reached('acked') ? 0 : 1);
      assert.equal(store.pending().length, reached('receive') && !reached('processed') ? 1 : 0);
      assert.equal(record.execution.events?.length ?? 0, terminal || reached('applied') ? 1 : 0);
      assert.equal(record.execution.reservation.status === 'released', terminal && reached('applied'));
      assert.equal(!!store.ledger.cleared(intent.repositoryId, intent.gateRunId), terminal && reached('receipt'));
      assert.equal(record.gateRelease === 'confirmed', terminal && reached('confirmed'));
      if (!terminal || !reached('acked')) assert.equal(f.gate.reserve(intent.repositoryId, f.currentOwner).ok, false);
      await assert.rejects(supervisor.start(intent, input, audit));
      await supervisor.replay(intent, audit);
      await supervisor.recover(intent, audit);
      assert.deepEqual(await finish(f), drained);
      assert.deepEqual(await finish(f), drained);
      assert.deepEqual(journal.history(intent).slice(0, history.length), history);
      await verifyOnce(f);
    });
  }
}

async function held(f) {
  const { intent, deps, store, audit } = f;
  assert.equal((await settleOwnedLaunch(deps, intent, audit)).ok, false);
  assert.equal((await store.readAttempt(intent)).gateRelease, 'pending');
  assert.equal(store.ledger.cleared(intent.repositoryId, intent.gateRunId), null);
  assert.equal(store.ledger.read(intent.repositoryId).run.id, intent.gateRunId);
}

function append(f, report, extra = {}) {
  const item = { id: randomUUID(), observedAt: 110, report, ...extra };
  f.journal.transaction(f.intent, tx => tx.append(item));
  return item;
}

test('paired backup with outstanding deliveries resumes without a second launch or handoff', async t => {
  const f = await setup(t);
  await apply(f);
  const { intent, audit, currentOwner } = f;
  const pending = f.journal.pending(intent);
  assert.equal(pending.length, 1);
  await restore(f);
  assert.deepEqual(f.journal.pending(intent), pending);
  assert.deepEqual(f.store.pending().map(item => item.id), [pending[0].id]);
  gateValue(await settleOwnedLaunch(f.deps, intent, audit));
  const repo = intent.repositoryId;
  gateValue(f.gate.pause(repo, currentOwner));
  const handoff = gateValue(f.gate.beginHandoff(repo, currentOwner));
  assert.equal(f.gate.reconcile(repo, handoff).ok, false);
  assert.deepEqual(await f.supervisor.replay(intent, audit), []);
  gateValue(f.gate.reconcile(repo, handoff));
  await verifyOnce(f);
});

test('pre-bind cancellation cannot mint a launch right', async t => {
  const f = await setup(t);
  const { supervisor, intent, audit } = f;
  assert.equal((await supervisor.cancel(intent, audit)).terminal.kind, 'never_started_confirmed');
  assert.deepEqual(await finish(f), drained);
  await assert.rejects(supervisor.start(intent, input, audit));
  assert.equal(f.launches.length, 0);
  assert.equal(f.store.ledger.cleared(intent.repositoryId, intent.gateRunId).launchPermitted, false);
});

test('independent termination proof is required even with a matching imported exit', async t => {
  const f = await setup(t);
  const { supervisor, intent, audit, external } = f;
  const { workerId, ownerEpoch, fence, attemptId, reservationId } = intent;
  const exit = { workerId, ownerEpoch, fence, attemptId, reservationId, launchIntent: intent, kind: 'exit_confirmed' };
  external.verify = async () => 'unknown';
  await apply(f);
  await supervisor.ingest(intent, [exit], audit);
  assert.equal(f.journal.read(intent).terminal, undefined);
  await held(f);
  external.verify = async () => 'terminated_and_reconciled';
  await supervisor.recover(intent, audit);
  assert.deepEqual(await finish(f), drained);
  assert.equal((await f.store.readAttempt(intent)).execution.exitReports.length, 1);
});

test('a sequence gap holds the slot until the missing event is applied and redelivered', async t => {
  const f = await setup(t);
  await apply(f, complete({ kind: 'interrupted' }, 2));
  await held(f);
  const progress = { ...header, kind: 'progress', messageRef: 'fixture' };
  await f.supervisor.ingest(f.intent, [progress], f.audit);
  await f.supervisor.replay(f.intent, f.audit);
  assert.deepEqual(await finish(f), drained);
  assert.deepEqual((await f.store.readAttempt(f.intent)).execution.events.map(e => e.sequence), [1, 2]);
});

test('an unsealed or substituted candidate cannot pass as the applied checkpoint', async t => {
  const f = await setup(t);
  await apply(f, candidate, { ...checkpoint, status: 'draft' });
  await held(f);
  await f.supervisor.ingest(f.intent, [candidate], f.audit, checkpoint);
  assert.equal((await f.store.readAttempt(f.intent)).execution.reservation.status, 'reconciling');
  await held(f);
  assert.ok(f.journal.pending(f.intent).some(d => d.checkpoint?.status === 'draft'));
});

test('same checkpoint ID, different sealed artifact: no premature clear', async t => {
  const f = await setup(t);
  await apply(f, candidate);
  append(f, candidate, { checkpoint: { ...checkpoint, artifactDigest: 'sha256:other' } });
  await held(f);
});

for (const [name, alter] of [
  ['same sequence, different content', () => ({ ...interrupted, occurredAt: 102 })],
  ['other attempt', () => ({ ...interrupted, attemptId: id(99) })],
  ['old owner', exit => ({ ...exit, ownerEpoch: 'old', launchIntent: { ...exit.launchIntent, ownerEpoch: 'old' } })],
  ['other repository', exit => ({ ...exit, launchIntent: { ...exit.launchIntent, repositoryId: '202' } })],
]) {
  test('journal-only: ' + name, async t => {
    const f = await setup(t);
    await apply(f);
    const item = append(f, alter(f.journal.read(f.intent).terminal));
    assert.equal(f.store.pending().some(p => p.id === item.id), false);
    await held(f);
    assert.deepEqual(f.journal.pending(f.intent).at(-1), item);
  });
}

test('matching ID in Inbox cannot vouch for another Journal payload', async t => {
  const f = await setup(t);
  await apply(f);
  const item = append(f, { ...interrupted, occurredAt: 102 });
  f.store.receive({ id: item.id, intent: f.intent,
    evidence: { observedAt: 110, launch: null, exit: null, completion: interrupted } });
  await held(f);
  await f.supervisor.replay(f.intent, f.audit);
  await held(f);
  assert.deepEqual(f.journal.pending(f.intent).at(-1), item);
});

for (const collision of ['payload', 'timestamp']) {
  test('same ID, different ' + collision + ': independently applied evidence cannot hide message_reuse', async t => {
    const f = await setup(t);
    await apply(f);
    const { store, journal, intent } = f;
    const item = append(f, interrupted);
    const started = journal.history(intent)[0].report;
    const evidence = collision === 'timestamp'
      ? { observedAt: 109, launch: null, exit: null, completion: interrupted }
      : { observedAt: 110, launch: started, exit: null, completion: null };
    store.receive({ id: item.id, intent, evidence });
    await held(f);
    assert.deepEqual(journal.pending(intent).at(-1), item);
  });
}

test('Inbox write with unrecorded evidence blocks the actual #48 ledger even with no Journal counterpart', async t => {
  const f = await setup(t);
  await apply(f);
  const key = randomUUID();
  f.store.receive({ id: key, intent: f.intent,
    evidence: { observedAt: 110, launch: null, exit: null, completion: { ...interrupted, occurredAt: 102 } } });
  await held(f);
  assert.throws(() => f.store.processed(key), /unrecorded_evidence/);
});

test('a second Journal connection appending after the Domain read prevents clear', async t => {
  const f = await setup(t);
  await apply(f);
  const other = new SQLiteSupervisorJournal(f.journalPath);
  t.after(() => other.close());
  const read = f.store.readAttempt.bind(f.store);
  f.store.readAttempt = async intent => {
    const result = await read(intent);
    f.store.readAttempt = read;
    append({ intent, journal: other }, { ...interrupted, occurredAt: 102 });
    return result;
  };
  await held(f);
  await f.supervisor.replay(f.intent, f.audit);
  assert.equal((await read(f.intent)).execution.evidenceConflict, true);
  await held(f);
});

test('Journal writer is fenced through receipt commit; independent repo enters while the first is held', async t => {
  const f = await setup(t);
  const { store, intent, deps, gate, currentOwner } = f;
  await apply(f);
  const competitor = new DatabaseSync(f.journalPath, { timeout: 0 });
  t.after(() => competitor.close());
  const transact = store.ledger.transaction.bind(store.ledger);
  let checked = false;
  store.ledger.transaction = (repo, action) => {
    const result = transact(repo, action);
    if (!checked && store.ledger.cleared(repo, intent.gateRunId)) {
      assert.throws(() => competitor.exec('BEGIN IMMEDIATE'), { errcode: 5 });
      checked = true;
    }
    return result;
  };
  store.ledger.initialize('202', currentOwner);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const lane = deps.withAdmission(intent.repositoryId, async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  try {
    await deps.withAdmission('202', async () => {
      gateValue(gate.resume('202', currentOwner));
      gateValue(gate.reserve('202', currentOwner));
    });
  } finally {
    release.resolve();
    await lane;
  }
  assert.deepEqual(await finish(f), drained);
  assert.ok(checked);
  competitor.exec('BEGIN IMMEDIATE; ROLLBACK');
});

test('retries with multiple pending IDs converge; late contradiction holds the repo, not the next Attempt', async t => {
  const f = await setup(t);
  await apply(f);
  const { intent, supervisor, store, audit, journal } = f;
  for (const item of journal.history(intent)) append(f, item.report);
  assert.deepEqual(await finish(f), drained);
  const { execution } = await store.readAttempt(intent);
  assert.deepEqual(execution.events, [interrupted]);
  assert.equal(execution.exitReports.length, 1);
  const next = await reserveNext(f, execution.task);
  await supervisor.start(next, input, audit);
  const running = await store.read(next.taskId);
  await supervisor.ingest(intent, [{ ...interrupted, occurredAt: 102 }], audit);
  assert.equal((await store.readAttempt(intent)).execution.evidenceConflict, true);
  assert.deepEqual(await store.read(next.taskId), running);
  const state = store.ledger.read(intent.repositoryId);
  assert.equal(state.paused, true);
  assert.deepEqual(state.reviewRequired.intent, intent);
  assert.equal(state.run.id, next.gateRunId);
  assert.equal(f.gate.resume(intent.repositoryId, f.currentOwner).ok, false);
  assert.equal(f.launches.length, 2);
  store.verify();
});
