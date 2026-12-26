import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { OwnershipGate, type Evidence } from '../src/v2/execution-ownership/gate.ts';
import { restoreBackup, Scheduler } from '../src/v2/scheduler/index.ts';
import { clear, fixtureChecks, openLedger, v1 } from './fixtures/execution-ownership.ts';
import { audit, query, setup } from './fixtures/scheduler.ts';

function directory(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'cutover-drill-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function value<T>(result: { ok: true; value: T } | { ok: false; reason: string }) {
  if (!result.ok) assert.fail(result.reason);
  return result.value;
}

function denied(result: unknown, reason: string) {
  assert.deepEqual(result, { ok: false, reason });
}

// The legacy engine, inventory, receipts and approvals are synthetic.
// No migration adapter between this Gate fixture and Scheduler is assumed.
test('partial cutover: lost commit reply, orphan on the other repo, restart and scoped reverse approval', t => {
  const path = join(directory(t), 'gate.db');
  const a = '101', b = '202';
  const proof = new Map<string, Evidence>([[a, clear], [b, clear]]);
  const { checks, approve } = fixtureChecks();
  const trust = { ...checks, observe: (repo: string) => proof.get(repo)! };
  let db = openLedger(path);
  try {
    const gate = new OwnershipGate(db.ledger, trust);
    db.seed(a);
    db.seed(b);
    value(gate.resume(b, v1));
    const run = value(gate.reserve(b, v1));
    value(gate.releaseForLaunch(b, v1, run));
    value(gate.pause(b, v1));
    const forward = value(gate.beginHandoff(a, v1));
    const pending = value(gate.beginHandoff(b, v1));
    proof.set(b, { ...clear, processes: [{ supervisor: 'absent' }], settledRunId: run });
    denied(gate.settle(b, run), 'orphan');
    denied(gate.reconcile(b, pending), 'orphan');
    const proposal = value(gate.reconcile(a, forward));
    approve('A-forward', proposal);
    db.faults.afterCommit = () => { throw Error('lost reply'); };
    denied(gate.commitHandoff(a, forward, 'A-forward'), 'unavailable');
    db.close();
    db = openLedger(path);
    const restarted = new OwnershipGate(db.ledger, trust);
    const changed = value(restarted.status(a));
    assert.equal(changed.owner.engine, 'v2');
    assert.ok(changed.paused && !changed.handoff && !changed.run);
    assert.deepEqual(JSON.parse(String(db.receipt(forward)?.payload)).transfer, proposal);
    denied(restarted.commitHandoff(a, forward, 'A-forward'), 'stale_handoff');
    denied(restarted.reserve(a, v1), 'stale_owner');
    denied(restarted.reserve(a, changed.owner), 'paused');
    const blocked = value(restarted.status(b));
    assert.deepEqual(blocked.owner, v1);
    assert.ok(blocked.paused);
    assert.deepEqual(blocked.run, { id: run, phase: 'released' });
    assert.equal(blocked.handoff?.id, pending);
    assert.equal(db.receipt(pending), undefined);
    proof.set(b, { ...clear, processes: 'unknown', settledRunId: run });
    denied(restarted.settle(b, run), 'unreconciled');
    denied(restarted.resume(b, v1), 'handoff_pending');

    const reverse = value(restarted.beginHandoff(a, changed.owner));
    approve('A-reverse', value(restarted.reconcile(a, reverse)));
    denied(restarted.commitHandoff(a, reverse, 'A-forward'), 'approval_required');
    proof.set(a, { ...clear, handoffWitness: 'new-backup-and-remote-receipts' });
    denied(restarted.commitHandoff(a, reverse, 'A-reverse'), 'unreconciled');
    const latest = value(restarted.reconcile(a, reverse));
    denied(restarted.commitHandoff(a, reverse, 'A-reverse'), 'approval_required');
    approve('A-reverse-new', latest);
    const returned = value(restarted.commitHandoff(a, reverse, 'A-reverse-new'));
    assert.equal(returned.engine, 'v1');
    assert.notEqual(returned.epoch, v1.epoch);
    denied(restarted.reserve(a, returned), 'paused');
    denied(restarted.resume(a, v1), 'stale_owner');
    denied(restarted.resume(a, changed.owner), 'stale_owner');
    assert.ok(db.receipt(reverse) && db.receipt(forward));
    assert.deepEqual(value(restarted.status(b)), blocked);

    // Empty inventory alone cannot settle a released run. Even a matching
    // receipt cannot override an observed live process after restart.
    proof.set(b, clear);
    denied(restarted.settle(b, run), 'unreconciled');
    denied(restarted.reconcile(b, pending), 'busy');
    proof.set(b, { ...clear, processes: [{ supervisor: 'verified' }], settledRunId: run });
    denied(restarted.settle(b, run), 'running');
    denied(restarted.reconcile(b, pending), 'running');
    assert.deepEqual(value(restarted.status(b)), blocked);
    proof.set(b, { ...clear, externalState: 'unknown', settledRunId: run });
    denied(restarted.settle(b, run), 'unreconciled');
    proof.set(b, { ...clear, settledRunId: run });
    value(restarted.settle(b, run));
    value(restarted.reconcile(b, pending));
    denied(restarted.commitHandoff(b, pending, 'A-forward'), 'approval_required');
    assert.equal(value(restarted.status(b)).handoff?.id, pending);
    assert.equal(db.receipt(pending), undefined);
  } finally { db.close(); }
});

test('paused multi-repository restore preserves the unresolved claim alongside a settled neighbour', async t => {
  const dir = directory(t);
  const source = join(dir, 'scheduler.db'), file = join(dir, 'backup.db'), output = join(dir, 'restore.db');
  let close!: () => void;
  const f = await setup({ after(fn) { close = fn; } }, { path: source });
  let closed = false;
  try {
    const a = await f.scheduler.dispatch(f.a.ticket, audit);
    const c = await f.scheduler.dispatch(f.c.ticket, audit);
    assert.equal(a.kind, 'committed');
    assert.equal(c.kind, 'committed');
    for (const job of [a, c]) assert.equal(await Promise.race([f.waitForLaunch(job.intent.attemptId).promise, job.done]), undefined);
    await f.scheduler.setPaused(true, audit);
    f.finish(f.c.plan);
    assert.equal((await c.done).kind, 'settled');
    f.controls.proof = false;
    f.finish(f.a.plan);
    assert.equal((await a.done).kind, 'hold');
    const before = f.scheduler.view();
    assert.deepEqual(before.activeJobs.map(j => j.intent), [a.intent]);
    const latest = f.scheduler.position();
    const receipt = await f.scheduler.backup(file);
    close();
    closed = true;
    const position = await restoreBackup(file, output, receipt, latest);
    const restored = new Scheduler(output, position, f.policy, f.services);
    try {
      assert.deepEqual(restored.view(), before);
      assert.ok(restored.view().paused);
      assert.deepEqual(await restored.recover(a.intent, audit), { kind: 'hold', reason: 'unresolved', intent: a.intent });
      assert.deepEqual(restored.view().activeJobs.map(j => j.intent), [a.intent]);
      // The shared pool alone would hold B even if the maintenance pause failed.
      assert.deepEqual(await restored.dispatch(f.b.ticket, audit), { kind: 'hold', reason: 'dispatch_paused' });
      assert.deepEqual(await restored.dispatch(f.a.ticket, audit), { kind: 'hold', reason: 'pending', intent: a.intent });
      assert.deepEqual(await restored.dispatch(f.c.ticket, audit), { kind: 'hold', reason: 'settled', intent: c.intent });
      const holds = () => query(output, 'SELECT repo,attempt,reservation,state FROM holds ORDER BY repo');
      const claim = ({ intent }: typeof a, state: string) => ({ repo: intent.repositoryId,
        attempt: intent.attemptId, reservation: intent.reservationId, state });
      assert.deepEqual(holds(), [claim(a, 'held'), claim(c, 'used')]);
      const confirmations = () => query(output, 'SELECT id, confirmed FROM attempts ORDER BY id');
      assert.deepEqual(confirmations(), [{ id: a.intent.attemptId, confirmed: 0 }, { id: c.intent.attemptId, confirmed: 1 }]
        .sort((x, y) => x.id.localeCompare(y.id)));
      f.controls.proof = true;
      assert.equal((await restored.recover(a.intent, audit)).kind, 'settled');
      assert.deepEqual(restored.view().activeJobs, []);
      assert.ok(restored.view().paused);
      assert.deepEqual(confirmations().map(row => row.confirmed), [1, 1]);
      assert.deepEqual(holds(), [claim(a, 'used'), claim(c, 'used')]);
      assert.deepEqual(query(output, 'SELECT 1 FROM inbox WHERE NOT processed'), []);
      assert.deepEqual(query(output, 'SELECT 1 FROM deliveries WHERE NOT ack'), []);
      assert.equal(f.controls.spawn, 2);
      assert.equal(f.controls.activate, 2);
      await assert.rejects(restoreBackup(file, output + '.old', receipt, restored.position()), /restore_stale/);
    } finally { restored.close(); }
  } finally { if (!closed) close(); }
});
