import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileOwnedLaunch, settleOwnedLaunch, startOwnedExecution } from '../src/v2/execution-ownership/coordinator.ts';
import { OwnershipGate } from '../src/v2/execution-ownership/gate.ts';
import { clear } from './fixtures/execution-ownership.ts';
import { launchBlock } from '../src/v2/authority.ts';
import type { DispatchFacts } from '../src/v2/authority.ts';
import { deferred, FakeAgentAdapter, FakeExecutionStore } from '../src/v2/fakes.ts';
import { beginLaunch, markRunning, recordAgentEvent, requeueTask, reserveTask } from '../src/v2/lifecycle.ts';
import type { Completion } from '../src/v2/lifecycle.ts';
import type { Approval, ApprovalTarget, ExitReceipt, LaunchReceipt, RunSpec } from '../src/v2/model.ts';
import { startInputMatches } from '../src/v2/observations.ts';
import type { StartInput } from '../src/v2/ports.ts';

import { id, taskId, sessionId, checkpointId, scope, diff, finalDiff, queued, spec, attempt, reservation, capability, savedSession, checkpoint, header, complete, gateValue, ownedFixture, reserveNext } from './fixtures/owned.ts';

test('fault before Gate bind: exact cancellation clears both pre-launch reservations', async t => {
  const f = ownedFixture(t);
  const { gate, intent, deps, db, audit, canceled, store } = f;
  db.faults.beforeCommit = () => { throw new Error('before bind commit'); };
  await assert.rejects(f.start(), /unavailable/);
  db.faults.beforeCommit = undefined;
  const run = gateValue(gate.status(intent.repositoryId)).run;
  assert.equal(run?.intent, undefined);
  assert.equal((await store.read(taskId))?.execution.reservation.status, 'reserved');
  assert.equal(f.adapter.calls.length, 0);
  f.checks.observe({ ...clear, settledRunId: intent.gateRunId });
  assert.deepEqual(await reconcileOwnedLaunch(deps, intent,
    { launch: null, completion: null, exit: canceled, observedAt: 103 }, audit)
    .then(execution => execution.reservation.status, (error: Error) => error.message), 'released');
});

test('control: an unbound Gate reservation can be canceled without a Domain operation', t => {
  const f = ownedFixture(t, true);
  assert.deepEqual(f.gate.settle(f.intent.repositoryId, f.intent.gateRunId), { ok: false, reason: 'unreconciled' });
  f.checks.observe({ ...clear, settledRunId: f.intent.gateRunId });
  gateValue(f.gate.settle(f.intent.repositoryId, f.intent.gateRunId));
});

async function domainRelease(f: ReturnType<typeof ownedFixture>) {
  const { deps, intent, audit, started, exited } = f;
  await f.start();
  return reconcileOwnedLaunch(deps, intent,
    { launch: started, completion: complete({ kind: 'interrupted' }), exit: exited, observedAt: 103 }, audit);
}

test('control: Gate release retries after Domain release and a Gate write failure', async t => {
  const f = ownedFixture(t);
  const { intent, deps, gate, db } = f;
  assert.equal((await domainRelease(f)).reservation.status, 'released');
  f.checks.observe({ ...clear, settledRunId: intent.gateRunId });
  db.faults.beforeCommit = () => { throw new Error('before settle commit'); };
  assert.deepEqual(await settleOwnedLaunch(deps, intent), { ok: false, reason: 'unavailable' });
  db.faults.beforeCommit = undefined;
  assert.equal(gateValue(gate.status(intent.repositoryId)).run?.id, intent.gateRunId);
  gateValue(await settleOwnedLaunch(deps, intent));
});

test('settles the old Gate Run when the Domain has advanced to a new Attempt', async t => {
  const f = ownedFixture(t);
  const { intent, deps, store, audit, goodFacts } = f;
  const released = await domainRelease(f);
  assert.equal(released.reservation.status, 'released');
  const nextAttemptId = id<'attempt'>(41);
  const nextReservationId = id<'reservation'>(42);
  await deps.withAdmission(intent.repositoryId, async () => {
    const current = await store.read(taskId);
    assert.ok(current);
    const task = requeueTask(released.task, 'human_recovery');
    const nextAttempt = { ...attempt, id: nextAttemptId, number: 2, spec: { ...spec, attemptId: nextAttemptId,
      reservationId: nextReservationId, fence: 'next-fence' } };
    const nextReservation = { ...reservation, id: nextReservationId, attemptId: nextAttemptId,
      ownerEpoch: intent.ownerEpoch, fence: 'next-fence' };
    const execution = reserveTask(task, nextAttempt, nextReservation, goodFacts);
    await store.commit(current.revision, { revision: current.revision + 1, execution }, audit);
  });
  f.checks.observe({ ...clear, settledRunId: intent.gateRunId });
  assert.equal((await store.read(taskId))?.execution.attempt.id, nextAttemptId);
  assert.deepEqual(f.gate.reserve(intent.repositoryId, f.currentOwner), { ok: false, reason: 'busy' });
  const restartedGate = new OwnershipGate(f.db.ledger, f.checks.checks);
  assert.deepEqual(await settleOwnedLaunch({ ...deps, gate: restartedGate }, intent), { ok: true, value: undefined });
});

test('a verified handoff payload reaches the starter', async t => {
  const f = ownedFixture(t);
  const { deps, goodFacts, intent, adapter, audit } = f;
  const handoffSpec: RunSpec = { ...spec, diff: finalDiff, intent: { kind: 'handoff', checkpointId } };
  const handoffFacts: DispatchFacts = { ...goodFacts, observedDiff: finalDiff,
    continuation: { kind: 'handoff', checkpoint, authorized: true } };
  const execution = reserveTask({ ...queued, checkpointId }, { ...attempt, spec: handoffSpec },
    { ...reservation, ownerEpoch: intent.ownerEpoch }, handoffFacts);
  const store = new FakeExecutionStore([{ revision: 1, execution }]);
  const input = { kind: 'handoff', checkpoint, prompt: 'fixture' } as const;
  assert.equal(launchBlock(execution.task, execution.attempt, execution.reservation, handoffFacts), null);
  assert.equal(startInputMatches(handoffSpec, input, checkpoint), true);
  await startOwnedExecution({ ...deps, store, dispatchFacts: () => handoffFacts }, intent, adapter, input, audit);
  assert.equal(adapter.calls.length, 1);
});

test('a matching launch report that contradicts a Domain cancellation stops Gate settlement', async t => {
  const f = ownedFixture(t);
  const { deps, intent, audit, canceled, started } = f;
  const noAck = new FakeAgentAdapter(async () => { throw new Error('launch response lost'); });
  await assert.rejects(f.start(noAck), /launch response lost/);
  const submit = (launch: LaunchReceipt | null, exit: ExitReceipt | null) =>
    reconcileOwnedLaunch(deps, intent, { launch, completion: null, exit, observedAt: 103 }, audit);
  assert.equal((await submit(null, canceled)).reservation.status, 'released');
  const contradictory = await submit(started, null);
  f.checks.observe({ ...clear, settledRunId: intent.gateRunId });
  const settled = await settleOwnedLaunch(deps, intent);
  assert.deepEqual({ conflict: contradictory.evidenceConflict, gateCleared: settled.ok },
    { conflict: true, gateCleared: false });
});

test('Domain-only permit cannot spend an unbound Gate run', async t => {
  const f = ownedFixture(t);
  const { intent, execution, goodFacts, gate, store, audit } = f;
  await store.commit(1, { revision: 2, execution: beginLaunch(execution, goodFacts, intent) }, audit);
  assert.deepEqual(await gate.releaseV2ForLaunch(intent, store, 2, () => goodFacts, { kind: 'fresh', prompt: 'fixture' }),
    { ok: false, reason: 'launch_binding' });
  assert.equal(gateValue(gate.status(intent.repositoryId)).run?.phase, 'reserved');
  assert.equal(f.adapter.calls.length, 0);
});

test('Disable between Domain commit and Gate decision blocks launch even before acknowledgement', async t => {
  const f = ownedFixture(t);
  f.store.afterCommit = async () => f.updateFacts({ ...f.goodFacts, projectEnabled: false });
  await assert.rejects(f.start(), /domain_denied/);
  assert.equal(f.adapter.calls.length, 0);
  assert.equal(gateValue(f.gate.status(f.intent.repositoryId)).run?.phase, 'reserved');
  assert.equal((await f.store.read(taskId))?.execution.reservation.status, 'launching');
});

test('a committed Gate decision drains after Pause and an acknowledgement loss cannot start again', async t => {
  const f = ownedFixture(t);
  const invoked = deferred<void>();
  const ack = deferred<void>();
  const adapter = new FakeAgentAdapter(async () => {
    invoked.resolve();
    await ack.promise;
    throw new Error('ack lost');
  });
  const start = f.start(adapter);
  const rejected = assert.rejects(start, /ack lost/);
  await invoked.promise;
  await f.deps.withAdmission(f.intent.repositoryId, async () => {
    gateValue(f.gate.pause(f.intent.repositoryId, f.currentOwner));
    f.updateFacts({ ...f.goodFacts, globallyPaused: true });
  });
  await assert.rejects(f.start(adapter), /paused|stale_run/);
  ack.resolve();
  await rejected;
  assert.equal(adapter.calls.length, 1);
  assert.equal(gateValue(f.gate.status(f.intent.repositoryId)).run?.phase, 'released');
});

test('stale epoch and fence do not replace a bound launch', async t => {
  const f = ownedFixture(t);
  gateValue(f.gate.bindV2Launch(f.intent));
  assert.deepEqual(f.gate.bindV2Launch({ ...f.intent, ownerEpoch: 'old' }), { ok: false, reason: 'stale_owner' });
  assert.deepEqual(f.gate.bindV2Launch({ ...f.intent, fence: 'old' }), { ok: false, reason: 'launch_binding' });
  assert.deepEqual(gateValue(f.gate.status(f.intent.repositoryId)).run?.intent, f.intent);
});

type Fixture = ReturnType<typeof ownedFixture>;
const submit = (f: Fixture, launch: LaunchReceipt | null, exit: ExitReceipt | null, completion: Completion | null = null) =>
  reconcileOwnedLaunch(f.deps, f.intent, { launch, exit, completion, observedAt: 103 }, f.audit);
const certify = (f: Fixture) => f.checks.observe({ ...clear, settledRunId: f.intent.gateRunId });

test('unbound cancellation requires a trusted association and current irreversible cancellation proof', async t => {
  const f = ownedFixture(t);
  certify(f);
  await assert.rejects(submit(f, null, f.canceled), /manual_reconciliation/);
  assert.deepEqual(f.gate.settle(f.intent.repositoryId, f.intent.gateRunId), { ok: false, reason: 'launch_binding' });
  assert.equal((await f.store.read(taskId))?.execution.reservation.status, 'reserved');

  f.checks.observe(clear);
  f.db.faults.beforeCommit = () => { throw new Error('bind not committed'); };
  await assert.rejects(f.start(), /unavailable/);
  f.db.faults.beforeCommit = undefined;
  await assert.rejects(submit(f, null, f.canceled), /unreconciled/);
  await assert.rejects(submit(f, null, { ...f.canceled, fence: 'old' }), /launch_binding/);
  certify(f);
  await assert.rejects(f.start(), /unreconciled/);
  assert.equal((await submit(f, null, f.canceled)).reservation.status, 'released');
  assert.equal((await f.store.readAttempt(f.intent))?.gateRelease, 'pending');
  gateValue(await settleOwnedLaunch(f.deps, f.intent));
  assert.equal((await f.store.readAttempt(f.intent))?.gateRelease, 'confirmed');
  assert.equal(gateValue(f.gate.status(f.intent.repositoryId)).run, null);
  assert.equal(f.adapter.calls.length, 0);
});

for (const stage of ['intent journal', 'Domain release', 'Gate clear', 'Gate confirmation'] as const) {
  for (const fault of ['beforeCommit', 'afterCommit'] as const) {
    test(`${stage} ${fault}: recovery follows durable state and never replays start`, async t => {
      const f = ownedFixture(t);
      const { db, deps, gate, intent, store, adapter } = f;
      const canceled = () => submit(f, null, f.canceled);
      const clearGate = () => settleOwnedLaunch(deps, intent);
      const fail = () => { throw new Error('interrupted commit'); };
      const attemptFault = fault === 'beforeCommit' ? 'beforeAttemptCommit' : 'afterAttemptCommit';

      if (stage === 'intent journal') {
        store[attemptFault] = async () => fail();
        await assert.rejects(f.start(), /interrupted commit/);
        store[attemptFault] = undefined;
        assert.equal(gateValue(gate.status(intent.repositoryId)).run?.intent, undefined);
        assert.equal(Boolean(await store.readAttempt(intent)), fault === 'afterCommit');
        if (fault === 'beforeCommit') {
          certify(f);
          await assert.rejects(canceled(), /manual_reconciliation/);
          assert.equal(gateValue(gate.status(intent.repositoryId)).run?.id, intent.gateRunId);
          return;
        }
      } else {
        // Pause after the durable Domain permit, before the Gate spends its permit.
        store.afterCommit = async () => { gateValue(gate.pause(intent.repositoryId, f.currentOwner)); };
        await assert.rejects(f.start(), /paused/);
        store.afterCommit = undefined;
        assert.equal((await store.read(taskId))?.execution.reservation.status, 'launching');
      }

      certify(f);
      if (stage === 'Domain release') {
        store[fault] = async () => fail();
        await assert.rejects(canceled(), /interrupted commit/);
        store[fault] = undefined;
        const current = await store.read(taskId);
        const history = await store.readAttempt(intent);
        assert.equal(current?.execution.reservation.status, fault === 'beforeCommit' ? 'launching' : 'released');
        assert.equal(history?.execution.reservation.status, current?.execution.reservation.status);
        assert.deepEqual(history?.execution.exitEvidence, fault === 'afterCommit' ? f.canceled : undefined);
      }
      assert.equal((await canceled()).reservation.status, 'released');

      if (stage === 'Gate clear') {
        db.faults[fault] = fail;
        assert.deepEqual(await clearGate(), { ok: false, reason: 'unavailable' });
        db.faults[fault] = undefined;
        assert.equal(gateValue(gate.launchState(intent)).cleared !== null, fault === 'afterCommit');
        assert.equal((await store.readAttempt(intent))?.gateRelease, 'pending');
      }
      if (stage === 'Gate confirmation') {
        store[attemptFault] = async () => fail();
        await assert.rejects(clearGate(), /interrupted commit/);
        store[attemptFault] = undefined;
        assert.equal(gateValue(gate.launchState(intent)).cleared?.launchPermitted, false);
        assert.equal((await store.readAttempt(intent))?.gateRelease, fault === 'afterCommit' ? 'confirmed' : 'pending');
      }

      gateValue(await clearGate());
      const history = await store.readAttempt(intent);
      assert.equal(history?.gateRelease, 'confirmed');
      assert.equal(history?.audit.filter(({ event }) => event.reason === 'gate_release_confirmed').length, 1);
      gateValue(await clearGate());
      assert.deepEqual(await store.readAttempt(intent), history);
      assert.equal(gateValue(gate.status(intent.repositoryId)).run, null);
      assert.equal(adapter.calls.length, 0);
    });
  }
}

for (const first of ['reserved', 'bound', 'launching', 'running', 'reconciling', 'released'] as const) {
  test(`Gate settlement matrix from ${first} retains slots until Domain releases`, async t => {
    const f = ownedFixture(t);
    const { deps, gate, intent, store } = f;
    if (first === 'bound') gateValue(gate.bindV2Launch(intent));
    if (first === 'launching') {
      store.afterCommit = async () => { gateValue(gate.pause(intent.repositoryId, f.currentOwner)); };
      await assert.rejects(f.start(), /paused/);
      store.afterCommit = undefined;
    }
    if (first === 'running') {
      await f.start();
      const current = await store.read(taskId);
      assert.ok(current);
      await store.commit(current.revision, { revision: current.revision + 1, execution: markRunning(current.execution, f.started) }, f.audit);
    }
    if (first === 'reconciling') {
      await f.start();
      await submit(f, null, f.exited);
    }
    if (first === 'released') await domainRelease(f);
    certify(f);

    const before = await settleOwnedLaunch(deps, intent);
    assert.equal(before.ok, first === 'released');
    if (first === 'reserved') {
      await assert.rejects(submit(f, null, f.canceled), /manual_reconciliation/);
      assert.equal(gateValue(gate.status(intent.repositoryId)).run?.id, intent.gateRunId);
      return;
    }
    if (first === 'running' || first === 'reconciling') {
      await submit(f, f.started, f.exited, complete({ kind: 'interrupted' }));
    }
    if (first === 'bound' || first === 'launching') await submit(f, null, f.canceled);
    gateValue(await settleOwnedLaunch(deps, intent));
    assert.equal(gateValue(gate.status(intent.repositoryId)).run, null);
    assert.equal(gateValue(gate.launchState(intent)).cleared?.intent.attemptId, intent.attemptId);
    assert.equal((await store.readAttempt(intent))?.gateRelease, 'confirmed');
  });
}

test('new Attempt can be reserved after Domain release but cannot start until Gate confirms', async t => {
  const f = ownedFixture(t);
  const released = await domainRelease(f);
  certify(f);
  f.store.beforeAttemptCommit = async () => { throw new Error('confirmation stopped'); };
  await assert.rejects(settleOwnedLaunch(f.deps, f.intent), /confirmation stopped/);
  f.store.beforeAttemptCommit = undefined;
  const next = await reserveNext(f, released.task);
  await assert.rejects(f.start(f.adapter, next), /manual_reconciliation/);
  assert.equal(f.adapter.calls.length, 1);
  gateValue(await settleOwnedLaunch(f.deps, f.intent));
  await f.start(f.adapter, next);
  assert.equal(f.adapter.calls.length, 2);
});

test('a late contradiction pauses admission and preserves an already-started next Attempt', async t => {
  const f = ownedFixture(t);
  await f.start();
  certify(f);
  const released = await submit(f, null, f.canceled);
  gateValue(await settleOwnedLaunch(f.deps, f.intent));
  const next = await reserveNext(f, released.task);
  await f.start(f.adapter, next);
  const before = await f.store.read(taskId);
  const report = { ...f.audit, reason: 'late-start-report' };
  const outcome = await reconcileOwnedLaunch(f.deps, f.intent, {
    launch: f.started, exit: null, completion: null, observedAt: 104,
  }, report);
  assert.equal(outcome.evidenceConflict, true);
  assert.deepEqual(await f.store.read(taskId), before);
  const state = gateValue(f.gate.status(f.intent.repositoryId));
  assert.deepEqual(state.reviewRequired, { intent: f.intent, audit: report });
  assert.equal(state.run?.id, next.gateRunId);
  const history = await f.store.readAttempt(f.intent);
  assert.deepEqual(history?.execution.launchReports, [f.started]);
  assert.deepEqual(history?.execution.exitReports, [f.canceled]);
  assert.equal(history?.gateRelease, 'confirmed');
  assert.deepEqual(history?.audit.at(-1)?.event, report);
  assert.equal(f.adapter.calls.length, 2);
  await submit(f, f.started, null);
  assert.deepEqual(await f.store.readAttempt(f.intent), history);
  f.checks.observe({ ...clear, settledRunId: next.gateRunId });
  await reconcileOwnedLaunch(f.deps, next, {
    launch: null, exit: { ...f.canceled, ...next, launchIntent: next }, completion: null, observedAt: 104,
  }, f.audit);
  gateValue(await settleOwnedLaunch(f.deps, next));
  assert.deepEqual(f.gate.resume(f.intent.repositoryId, f.currentOwner), { ok: false, reason: 'manual_reconciliation' });
  assert.deepEqual(f.gate.reserve(f.intent.repositoryId, f.currentOwner), { ok: false, reason: 'manual_reconciliation' });
  const handoff = gateValue(f.gate.beginHandoff(f.intent.repositoryId, f.currentOwner));
  assert.deepEqual(f.gate.reconcile(f.intent.repositoryId, handoff), { ok: false, reason: 'manual_reconciliation' });
});

for (const first of ['conflict', 'clear'] as const) {
  test(`admission serializes late startup evidence and Gate clear: ${first} first`, async t => {
    const f = ownedFixture(t);
    await f.start();
    certify(f);
    await submit(f, null, f.canceled);
    const entered = deferred<void>();
    const proceed = deferred<void>();
    f.store.beforeAttemptCommit = async () => {
      entered.resolve();
      await proceed.promise;
    };
    const conflict = () => submit(f, f.started, null);
    const clearGate = () => settleOwnedLaunch(f.deps, f.intent);
    const initial = first === 'conflict' ? conflict() : clearGate();
    await entered.promise;
    const following = first === 'conflict' ? clearGate() : conflict();
    const state = gateValue(f.gate.launchState(f.intent));
    assert.equal(state.cleared !== null, first === 'clear');
    proceed.resolve();
    const result = await (first === 'conflict' ? following : initial);
    await (first === 'conflict' ? initial : following);
    assert.deepEqual(result, first === 'conflict' ? { ok: false, reason: 'launch_binding' } : { ok: true, value: undefined });
    assert.equal((await f.store.readAttempt(f.intent))?.execution.evidenceConflict, true);
    assert.equal(Boolean(gateValue(f.gate.status(f.intent.repositoryId)).reviewRequired), first === 'clear');
  });
}

test('a cancel that commits before the start prevents adapter invocation; a start that wins must reconcile', async t => {
  for (const first of ['cancel', 'start'] as const) {
    const f = ownedFixture(t);
    // The persisted Gate binding provides the association even without a Domain launch claim.
    gateValue(f.gate.bindV2Launch(f.intent));
    const cancel = () => submit(f, null, f.canceled);
    if (first === 'cancel') {
      certify(f);
      const cancelling = cancel();
      const start = f.start();
      await cancelling;
      await assert.rejects(start, /manual_reconciliation/);
      assert.equal(f.adapter.calls.length, 0);
      gateValue(await settleOwnedLaunch(f.deps, f.intent));
    } else {
      const starting = f.start();
      await starting;
      assert.equal(f.adapter.calls.length, 1);
      assert.deepEqual(await settleOwnedLaunch(f.deps, f.intent), { ok: false, reason: 'launch_binding' });
      await submit(f, f.started, f.exited, complete({ kind: 'interrupted' }));
      certify(f);
      gateValue(await settleOwnedLaunch(f.deps, f.intent));
    }
  }
});

function handoffFixture(f: Fixture) {
  const handoffSpec: RunSpec = { ...spec, diff: finalDiff, intent: { kind: 'handoff', checkpointId } };
  const target: ApprovalTarget = { operation: 'implement', category: 'db', diff: finalDiff };
  const grant: Approval = { id: id<'approval'>(18), scope, target, revision: 1, actorId: 'reviewer',
    status: 'granted', source: 'local', decidedAt: 99, expiresAt: 110 };
  const handoffFacts: DispatchFacts = { ...f.goodFacts, observedDiff: finalDiff, requiredApprovals: [target],
    approvals: [grant], continuation: { kind: 'handoff', checkpoint, authorized: true } };
  const execution = reserveTask({ ...queued, checkpointId }, { ...attempt, spec: handoffSpec },
    { ...reservation, ownerEpoch: f.intent.ownerEpoch }, handoffFacts);
  const store = new FakeExecutionStore([{ revision: 1, execution }]);
  const input: StartInput = { kind: 'handoff', checkpoint, prompt: 'fixture' };
  return { handoffFacts, store, input };
}

for (const changed of ['checkpoint', 'artifact', 'expired', 'revoked', 'diff'] as const) {
  test(`handoff rejects changed ${changed} at the final authorization boundary`, async t => {
    const f = ownedFixture(t);
    const { handoffFacts, store, input } = handoffFixture(f);
    let current = handoffFacts;
    store.afterCommit = async () => {
      if (changed === 'checkpoint' || changed === 'artifact') {
        const observed = changed === 'checkpoint' ? { ...checkpoint, id: id<'checkpoint'>(44) }
          : { ...checkpoint, artifactDigest: 'sha256:modified' };
        current = { ...handoffFacts, continuation: { kind: 'handoff', checkpoint: observed, authorized: true } };
      }
      if (changed === 'expired') current = { ...handoffFacts, now: 110 };
      if (changed === 'revoked') current = { ...handoffFacts, approvals: [] };
      if (changed === 'diff') current = { ...handoffFacts, observedDiff: diff };
    };
    await assert.rejects(startOwnedExecution({ ...f.deps, store, dispatchFacts: () => current },
      f.intent, f.adapter, input, f.audit), /domain_denied/);
    assert.equal(f.adapter.calls.length, 0);
    assert.equal(gateValue(f.gate.status(f.intent.repositoryId)).run?.phase, 'reserved');
    assert.equal((await store.read(taskId))?.execution.reservation.status, 'launching');
  });
}

function nativeFixture(f: Fixture) {
  const nativeSpec: RunSpec = { ...spec, intent: { kind: 'native_resume', sessionId } };
  const nativeFacts: DispatchFacts = { ...f.goodFacts, continuation: { kind: 'native_resume', session: savedSession },
    capabilities: [capability, { ...capability, operation: 'native_resume' }] };
  const execution = reserveTask({ ...queued, sessionId }, { ...attempt, spec: nativeSpec },
    { ...reservation, ownerEpoch: f.intent.ownerEpoch }, nativeFacts);
  const store = new FakeExecutionStore([{ revision: 1, execution }]);
  const input = { kind: 'native_resume', nativeId: savedSession.nativeId, prompt: 'fixture' } as const;
  return { store, input, nativeFacts };
}

test('native resume carries the current verified Session to input validation', async t => {
  const f = ownedFixture(t);
  const { store, input, nativeFacts } = nativeFixture(f);
  await startOwnedExecution({ ...f.deps, store, dispatchFacts: () => nativeFacts }, f.intent, f.adapter, input, f.audit);
  assert.equal(f.adapter.calls.length, 1);
});

for (const gatePhase of ['bound', 'released'] as const) {
  test(`a startup report followed by cancellation preserves the conflict with Gate ${gatePhase}`, async t => {
    const f = ownedFixture(t);
    if (gatePhase === 'released') await f.start();
    else gateValue(f.gate.bindV2Launch(f.intent));
    const reported = await submit(f, f.started, null);
    assert.equal(reported.reservation.status, 'reconciling');
    certify(f);
    const conflict = await submit(f, null, f.canceled);
    assert.equal(conflict.evidenceConflict, true);
    assert.deepEqual(conflict.launchReports, [f.started]);
    assert.deepEqual(conflict.exitReports, [f.canceled]);
    assert.equal(conflict.reservation.status, 'reconciling');
    assert.deepEqual(await settleOwnedLaunch(f.deps, f.intent), { ok: false, reason: 'launch_binding' });
    assert.equal(gateValue(f.gate.status(f.intent.repositoryId)).run?.id, f.intent.gateRunId);
  });
}

test('late evidence from the old epoch quarantines the repository after rollback to v1', async t => {
  const f = ownedFixture(t);
  await f.start();
  certify(f);
  await submit(f, null, f.canceled);
  gateValue(await settleOwnedLaunch(f.deps, f.intent));
  f.checks.observe(clear);
  const restored = f.transfer(f.currentOwner);
  gateValue(f.gate.resume(f.intent.repositoryId, restored));
  const next = gateValue(f.gate.reserve(f.intent.repositoryId, restored));
  await submit(f, f.started, null);
  assert.equal(gateValue(f.gate.status(f.intent.repositoryId)).run?.id, next);
  assert.deepEqual(f.gate.releaseForLaunch(f.intent.repositoryId, restored, next),
    { ok: false, reason: 'manual_reconciliation' });
});

test('released Attempt CAS may append evidence but must reject replacement of the original exit', async t => {
  const f = ownedFixture(t);
  const released = await domainRelease(f);
  certify(f);
  gateValue(await settleOwnedLaunch(f.deps, f.intent));
  const saved = await f.store.readAttempt(f.intent);
  assert.ok(saved);
  assert.deepEqual(saved.execution.exitEvidence, f.exited);

  // Simulate a late contradictory report that would overwrite rather than append.
  const replacement = { ...saved.execution, exitEvidence: f.canceled, exitReports: [f.canceled] };
  await assert.rejects(f.store.commitReleasedAttempt(saved.revision, replacement, 'confirmed', f.audit),
    /attempt_release_transition|evidence_conflict/);
  assert.deepEqual(await f.store.readAttempt(f.intent), saved);
  assert.deepEqual((await f.store.read(taskId))?.execution, released);
});

test('a second Task cannot commit an already allocated Attempt ID before intent registration', async t => {
  const f = ownedFixture(t);
  const otherTaskId = id<'task'>(89);
  const otherReservationId = id<'reservation'>(90);
  const other = reserveTask({ ...queued, id: otherTaskId }, {
    ...attempt, spec: { ...spec, scope: { ...scope, taskId: otherTaskId }, reservationId: otherReservationId },
  }, { ...reservation, taskId: otherTaskId, id: otherReservationId }, f.goodFacts);
  await assert.rejects(f.store.commit(0, { revision: 1, execution: other }, f.audit), /attempt_reuse|launch_binding/);
  assert.equal(await f.store.read(otherTaskId), null);
});

test('Handoff refuses a payload whose prompt is not a string', async t => {
  const f = ownedFixture(t);
  const { handoffFacts, store, input } = handoffFixture(f);
  const invalid = { ...input, prompt: 123 } as unknown as StartInput;
  await assert.rejects(startOwnedExecution({ ...f.deps, store, dispatchFacts: () => handoffFacts },
    f.intent, f.adapter, invalid, f.audit), /domain_denied/);
  assert.equal(f.adapter.calls.length, 0);
  assert.equal(gateValue(f.gate.status(f.intent.repositoryId)).run?.phase, 'reserved');
  assert.equal((await store.read(taskId))?.execution.reservation.status, 'reserved');
});

for (const boundary of ['Gate hold', 'Domain evidence'] as const) {
  test(`third review: acknowledgement lost after ${boundary} still stops admission and replays once`, async t => {
    const f = ownedFixture(t);
    await f.start();
    certify(f);
    await submit(f, null, f.canceled);
    gateValue(await settleOwnedLaunch(f.deps, f.intent));
    const before = await f.store.readAttempt(f.intent);
    const fail = () => { throw new Error('response lost'); };
    if (boundary === 'Gate hold') f.db.faults.afterCommit = fail;
    else f.store.afterAttemptCommit = async () => fail();
    await assert.rejects(submit(f, f.started, null), /unavailable|response lost/);
    f.db.faults.afterCommit = undefined;
    f.store.afterAttemptCommit = undefined;
    assert.deepEqual(f.gate.reserve(f.intent.repositoryId, f.currentOwner), { ok: false, reason: 'manual_reconciliation' });
    assert.equal((await submit(f, f.started, null)).evidenceConflict, true);
    const after = await f.store.readAttempt(f.intent);
    assert.equal(after?.revision, (before?.revision ?? 0) + 1);
    assert.deepEqual(after?.execution.launchReports, [f.started]);
    assert.deepEqual(after?.execution.exitReports, [f.canceled]);
  });
}

test('third review: a journaled cancel wins against a start queued before Gate bind', async t => {
  const f = ownedFixture(t);
  await f.store.registerLaunchIntent(f.intent, 1, f.audit);
  assert.equal(gateValue(f.gate.launchState(f.intent)).run?.intent, undefined);
  certify(f);
  const entered = deferred<void>();
  const proceed = deferred<void>();
  f.store.beforeCommit = async () => {
    entered.resolve();
    await proceed.promise;
  };
  const cancellation = submit(f, null, f.canceled);
  await entered.promise;
  const start = f.start();
  const result = assert.rejects(start, /manual_reconciliation/);
  proceed.resolve();
  assert.equal((await cancellation).reservation.status, 'released');
  await result;
  gateValue(await settleOwnedLaunch(f.deps, f.intent));
  assert.equal(f.adapter.calls.length, 0);
});

test('third review: a start queued before Gate bind wins and later cancellation is contradictory', async t => {
  const f = ownedFixture(t);
  const entered = deferred<void>();
  const proceed = deferred<void>();
  f.store.afterAttemptCommit = async () => {
    entered.resolve();
    await proceed.promise;
  };
  const start = f.start();
  await entered.promise;
  assert.equal(gateValue(f.gate.launchState(f.intent)).run?.intent, undefined);
  const cancellation = submit(f, f.started, f.canceled);
  proceed.resolve();
  await start;
  assert.equal((await cancellation).evidenceConflict, true);
  assert.equal(f.adapter.calls.length, 1);
  certify(f);
  assert.deepEqual(await settleOwnedLaunch(f.deps, f.intent), { ok: false, reason: 'launch_binding' });
});

test('all start modes reject malformed originals before permits and isolate validated data before admission', async t => {
  for (const mode of ['fresh', 'native_resume', 'handoff'] as const) {
    const f = ownedFixture(t);
    const native = nativeFixture(f);
    const handoff = handoffFixture(f);
    const { store, input, source, current } = mode === 'fresh'
      ? { store: f.store, input: { kind: 'fresh', prompt: 'fixture' } as const, source: undefined, current: f.goodFacts }
      : mode === 'native_resume' ? { ...native, source: savedSession, current: native.nativeFacts }
        : { ...handoff, source: checkpoint, current: handoff.handoffFacts };
    const deps = { ...f.deps, store, dispatchFacts: () => current };
    const before = await store.read(taskId);
    assert.ok(before);
    const trap = () => assert.fail('must not invoke external code');
    const invalid: unknown[] = [
      Object.defineProperty({ ...input }, 'extra', { value: true }),
      { ...input, [Symbol()]: true }, { kind: input.kind }, { ...input, prompt: 1 },
      Object.defineProperty({ ...input }, 'kind', { get: trap }),
      Object.defineProperty({ ...input }, 'prompt', { set: trap }),
      new Proxy(input, { ownKeys: trap }),
    ];
    if (input.kind === 'handoff') {
      const work = () => [...input.checkpoint.remainingWork];
      for (const remainingWork of [
        Object.defineProperty(work(), 'unexpected', { value: 'synthetic', enumerable: false }),
        Object.assign(work(), { extra: true }), Object.assign(work(), { [Symbol()]: true }),
        Object.defineProperty(work(), '0', { get: trap }), new Array(work().length), [42],
      ]) invalid.push({ ...input, checkpoint: { ...checkpoint, remainingWork } });
      invalid.push({ ...input, checkpoint: { ...checkpoint, worktree: {} } },
        { ...input, checkpoint: { ...checkpoint, scope: { ...scope, policyRevision: '1' } } },
        { ...input, checkpoint: { ...checkpoint, diff: Object.defineProperty({ ...finalDiff }, 'head', { get: trap }) } });
    }
    for (const value of invalid) {
      assert.equal(startInputMatches(before.execution.attempt.spec, value, source), false);
      await assert.rejects(startOwnedExecution(deps, f.intent, f.adapter, value as StartInput, f.audit), /domain_denied/);
      assert.deepEqual(await store.read(taskId), before);
      assert.equal(await store.readAttempt(f.intent), null);
      assert.deepEqual(store.events, []);
      const run = gateValue(f.gate.status(f.intent.repositoryId)).run;
      assert.equal(run?.phase, 'reserved');
      assert.equal(run?.intent, undefined);
      assert.equal(f.adapter.calls.length, 0);
    }
    const original = structuredClone(input);
    const result = startOwnedExecution(deps, f.intent, f.adapter, original, f.audit);
    Object.assign(original, { prompt: 'changed' });
    if (original.kind === 'handoff') {
      Object.assign(original.checkpoint.diff, { digest: 'changed' });
      Object.assign(original.checkpoint.remainingWork, { 0: 'changed' });
    }
    await result;
    assert.deepEqual(f.adapter.calls[0]?.[2], input);
  }
});

test('a second completion holds the Gate before clearance and blocks admission afterwards', async t => {
  for (const cleared of [false, true]) {
    const f = ownedFixture(t);
    const first = await domainRelease(f);
    certify(f);
    if (cleared) gateValue(await settleOwnedLaunch(f.deps, f.intent));
    const later = complete({ kind: 'candidate', checkpointId }, 2);
    const conflict = await submit(f, null, null, later);
    assert.equal(conflict.evidenceConflict, true);
    assert.deepEqual(conflict.attempt.completion, first.attempt.completion);
    assert.deepEqual(conflict.events, [...first.events ?? [], later]);
    assert.equal(await f.store.launchBlocked(f.intent), true);
    if (!cleared) assert.equal((await settleOwnedLaunch(f.deps, f.intent)).ok, false);
    const state = gateValue(f.gate.status(f.intent.repositoryId));
    assert.equal(Boolean(state.reviewRequired), cleared);
    assert.equal(state.run?.id, cleared ? undefined : f.intent.gateRunId);
  }
});

for (const order of ['together', 'exit-first', 'completion-first'] as const) {
  test(`review5 retains both contradictory reports, ${order}`, async t => {
    const f = ownedFixture(t);
    const first = await domainRelease(f);
    certify(f);
    gateValue(await settleOwnedLaunch(f.deps, f.intent));
    const later = complete({ kind: 'candidate', checkpointId }, 2);
    if (order === 'exit-first') await submit(f, null, f.canceled);
    if (order === 'completion-first') await submit(f, null, null, later);
    await submit(f, null, f.canceled, later);
    await submit(f, null, null, later);
    const saved = (await f.store.readAttempt(f.intent))?.execution;
    assert.ok(saved?.evidenceConflict);
    assert.equal(await f.store.launchBlocked(f.intent), true);
    assert.deepEqual(saved.exitReports, [f.exited, f.canceled]);
    assert.deepEqual(saved.attempt.completion, first.attempt.completion);
    assert.deepEqual(saved.events, [...first.events ?? [], later]);
  });
}

test('review5 rejects a foreign session before handoff settlement', async t => {
  const f = ownedFixture(t);
  const { handoffFacts, store, input } = handoffFixture(f);
  const deps = { ...f.deps, store, dispatchFacts: () => handoffFacts };
  await startOwnedExecution(deps, f.intent, f.adapter, input, f.audit);
  const initial = await store.read(taskId);
  assert.ok(initial);
  const running = markRunning(initial.execution, f.started);
  const revision = initial.revision + 1;
  await store.commit(initial.revision, { revision, execution: running }, f.audit);
  const event = { ...header, kind: 'session', session: { ...savedSession, status: 'active' } } as const;
  const foreign = { ...event, session: { ...event.session, taskId: id<'task'>(100) } };
  assert.throws(() => recordAgentEvent(running, foreign, 102), /session_binding/);
  const execution = { ...recordAgentEvent(running, event, 102), events: [foreign] };
  const before = await store.readAttempt(f.intent);
  const audit = store.events;
  const accepted = await store.commit(revision, { revision: revision + 1, execution }, f.audit)
    .then(() => true, () => false);
  if (accepted) {
    const output = { ...checkpoint, id: id<'checkpoint'>(77) };
    const result = await reconcileOwnedLaunch(deps, f.intent, {
      launch: null, completion: complete({ kind: 'candidate', checkpointId: output.id }, 2),
      exit: f.exited, observedAt: 103, checkpoint: output,
    }, f.audit);
    certify(f);
    const gate = await settleOwnedLaunch(deps, f.intent);
    assert.fail(`CAS accepted foreign session, task=${result.task.status}, reservation=${result.reservation.status}, gateCleared=${gate.ok}`);
  }
  assert.deepEqual(await store.read(taskId), { revision, execution: running });
  assert.deepEqual(await store.readAttempt(f.intent), before);
  assert.deepEqual(store.events, audit);
});

test('the final Gate boundary requires a validated payload even on direct calls', async t => {
  const f = ownedFixture(t);
  gateValue(f.gate.bindV2Launch(f.intent));
  const execution = beginLaunch(f.execution, f.goodFacts, f.intent);
  await f.store.commit(1, { revision: 2, execution }, f.audit);
  for (const input of [undefined, { kind: 'fresh', prompt: 1 }, { kind: 'fresh', prompt: 'x'.repeat(201) }]) {
    assert.deepEqual(await f.gate.releaseV2ForLaunch(f.intent, f.store, 2, () => f.goodFacts, input as StartInput),
      { ok: false, reason: 'domain_denied' });
    assert.equal(gateValue(f.gate.launchState(f.intent)).run?.phase, 'reserved');
  }
});

test('start and evidence use the intent and payload captured before waiting for admission', async t => {
  const f = ownedFixture(t);
  const binding = structuredClone(f.intent);
  const start = f.start(f.adapter, binding);
  Object.assign(binding, { fence: 'changed' });
  Object.assign(binding.worktree, { identity: 'other' });
  await start;
  assert.deepEqual(f.adapter.calls[0]?.[1], f.intent);
  const completion = complete({ kind: 'interrupted' });
  const result = submit(f, f.started, f.exited, completion);
  Object.assign(completion, { attemptId: id<'attempt'>(90) });
  assert.equal((await result).reservation.status, 'released');
});

test('completion before Gate permission is retained without adoption or start, even before bind', async t => {
  for (const bound of [false, true]) {
    const f = ownedFixture(t);
    await f.store.registerLaunchIntent(f.intent, 1, f.audit);
    if (bound) gateValue(f.gate.bindV2Launch(f.intent));
    const completion = complete({ kind: 'interrupted' });
    const saved = await submit(f, null, null, completion);
    assert.equal(saved.evidenceConflict, true);
    assert.deepEqual(saved.events, [completion]);
    assert.equal(saved.attempt.completion, null);
    assert.equal(saved.reservation.status, 'reconciling');
    await assert.rejects(f.start(), /manual_reconciliation/);
    assert.equal(f.adapter.calls.length, 0);
  }
});

test('recovery joins a valid handoff, then retains late progress without reverting the Task', async t => {
  const f = ownedFixture(t);
  const { handoffFacts, store, input } = handoffFixture(f);
  const deps = { ...f.deps, store, dispatchFacts: () => handoffFacts };
  await startOwnedExecution(deps, f.intent, f.adapter, input, f.audit);
  const output = { ...checkpoint, id: id<'checkpoint'>(77) };
  const event = { ...header, kind: 'session', session: { ...savedSession, status: 'active' } } as const;
  const released = await reconcileOwnedLaunch(deps, f.intent, {
    launch: f.started, events: [event], completion: complete({ kind: 'candidate', checkpointId: output.id }, 2),
    exit: f.exited, observedAt: 103, checkpoint: output,
  }, f.audit);
  assert.equal(released.task.status, 'verifying');
  assert.equal(released.task.sessionId, event.session.id);
  certify(f);
  gateValue(await settleOwnedLaunch(deps, f.intent));
  const late = { ...header, kind: 'progress', sequence: 3, messageRef: 'late' } as const;
  const submitLate = () => reconcileOwnedLaunch(deps, f.intent,
    { launch: null, events: [late], completion: null, exit: null, observedAt: 104 }, f.audit);
  await submitLate();
  const prior = await store.readAttempt(f.intent);
  await submitLate();
  assert.deepEqual(await store.readAttempt(f.intent), prior);
  assert.deepEqual(prior?.execution.events, [...released.events ?? [], late]);
  assert.deepEqual((await store.read(taskId))?.execution, released);
  assert.equal(await store.launchBlocked(f.intent), true);
  assert.ok(gateValue(f.gate.status(f.intent.repositoryId)).reviewRequired);
});
