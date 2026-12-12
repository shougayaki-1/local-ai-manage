import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { LaunchIntent } from '../../src/v2/launch-intent.ts';
import { recordAgentEvent, settleExecution } from '../../src/v2/lifecycle.ts';
import type { Completion, Execution } from '../../src/v2/lifecycle.ts';
import type { AuditEvent, ExecutionSnapshot, ExecutionStore } from '../../src/v2/ports.ts';

type Fixture = Readonly<{
  reserved: Execution;
  sameAttemptOnOtherTask: Execution;
  sameReservationOnOtherAttempt: Execution;
  running: Execution;
  released: Execution;
  releasedWithoutIntent: Execution;
  contradictory: Execution;
  laterCompletion: Completion;
  next: Execution;
  intent: LaunchIntent;
  audit: AuditEvent;
}>;

export type ExecutionStoreHarness = Readonly<{
  store: ExecutionStore;
  audit: () => readonly AuditEvent[] | Promise<readonly AuditEvent[]>;
  loseNextResponse: (write: 'commit' | 'attempt') => void;
  close?: () => void | Promise<void>;
}>;

/** Run unchanged against Fake and a SQLite harness with import and commit fault injection. */
export function executionStoreConformance(
  name: string, fixture: Fixture, open: (initial: readonly ExecutionSnapshot[]) => Promise<ExecutionStoreHarness>,
): void {
  const { reserved, intent, audit, running, released, contradictory, next } = fixture;
  const taskId = reserved.task.id;
  const initial = { revision: 1, execution: reserved };

  describe(name, () => {
    test('import rejects duplicate IDs and unmarked contradictory evidence', async () => {
      for (const duplicate of [reserved, fixture.sameAttemptOnOtherTask, fixture.sameReservationOnOtherAttempt]) {
        await assert.rejects(open([initial, { revision: 1, execution: duplicate }]));
      }
      await assert.rejects(open([{ revision: 1, execution: { ...contradictory, evidenceConflict: undefined } }]));
    });

    test('concurrent commits allocate Attempt and Reservation IDs once', async t => {
      for (const other of [fixture.sameAttemptOnOtherTask, fixture.sameReservationOnOtherAttempt]) {
        const h = await open([]);
        t.after(() => h.close?.());
        const results = await Promise.allSettled([
          h.store.commit(0, initial, audit), h.store.commit(0, { revision: 1, execution: other }, audit),
        ]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        const saved = await Promise.all([h.store.read(taskId), h.store.read(other.task.id)]);
        assert.equal(saved.filter(Boolean).length, 1);
        assert.equal((await h.audit()).length, 1);
      }
    });

    test('registration is idempotent and preserves allocation and snapshot CAS', async t => {
      const h = await open([initial]);
      t.after(() => h.close?.());
      const { store } = h;
      await assert.rejects(store.registerLaunchIntent({ ...intent, reservationId: next.reservation.id }, 1, audit));
      assert.equal(await store.readAttempt(intent), null);
      assert.deepEqual(await h.audit(), []);
      await store.registerLaunchIntent(intent, 1, audit);
      const registered = await store.readAttempt(intent);
      assert.ok(registered);
      await store.registerLaunchIntent(intent, 1, audit);
      await assert.rejects(store.registerLaunchIntent({ ...intent, gateRunId: 'changed' }, 1, audit));
      await assert.rejects(store.registerLaunchIntent(intent, 0, audit));
      assert.deepEqual(await store.readAttempt(intent), registered);
      assert.deepEqual(await store.read(taskId), initial);
      assert.deepEqual(await h.audit(), [audit]);
    });

    test('snapshot CAS atomically rejects evidence mutations and state rollback', async t => {
      const h = await open([{ revision: 3, execution: running }]);
      t.after(() => h.close?.());
      const { store } = h;
      const [first, second] = running.events ?? [];
      assert.ok(first && second);
      const prior = await store.readAttempt(intent);
      const baseline = await store.read(taskId);
      for (const bad of [
        { ...running, events: [first] }, { ...running, events: [second, first] },
        { ...running, events: [{ ...first, occurredAt: first.occurredAt - 1 }, second] },
        { ...running, events: [first, second, first] }, { ...running, launchReports: [] },
        { ...running, attempt: { ...running.attempt, status: 'reserved' as const },
          reservation: { ...running.reservation, status: 'reserved' as const } },
      ]) {
        await assert.rejects(store.commit(3, { revision: 4, execution: bad }, audit));
        assert.deepEqual(await store.read(taskId), baseline);
        assert.deepEqual(await store.readAttempt(intent), prior);
        assert.deepEqual(await h.audit(), []);
      }
      await assert.rejects(store.commit(2, { revision: 3, execution: released }, audit));
      await store.commit(3, { revision: 4, execution: released }, audit);
      assert.deepEqual((await store.readAttempt(intent))?.execution, released);
      assert.deepEqual(await h.audit(), [audit]);
    });

    test('a terminal journal rejects unmarked contradictions atomically and retains marked reports once', async t => {
      const h = await open([{ revision: 4, execution: released }]);
      const live = await open([{ revision: 3, execution: running }]);
      t.after(() => h.close?.());
      t.after(() => live.close?.());
      const { store } = h;
      const initialAttempt = await store.readAttempt(intent);
      assert.ok(initialAttempt);
      await store.commitReleasedAttempt(initialAttempt.revision, released, 'confirmed', audit);
      const prior = await store.readAttempt(intent);
      const baseline = await store.read(taskId);
      const events = released.events ?? [];
      const last = events.at(-1);
      const saved = released.attempt.completion;
      assert.ok(prior && last?.kind === 'complete' && saved);
      assert.strictEqual(settleExecution(released, last, null, audit.observedAt), released);
      const later = fixture.laterCompletion;
      const conflict = settleExecution(released, later, null, audit.observedAt);
      const progress = recordAgentEvent(released, { ...later, kind: 'progress', messageRef: 'late' }, audit.observedAt);
      const replaced = settleExecution(released, { ...later, sequence: last.sequence }, null, audit.observedAt);
      for (const report of [conflict, progress, replaced, contradictory]) assert.equal(report.evidenceConflict, true);
      for (const bad of [
        ...[conflict, progress, replaced, contradictory].map(report => ({ ...report, evidenceConflict: undefined })),
        { ...released, events: [...events, last] },
        { ...released, events: [...events, { ...later, sequence: later.sequence + 1 }] },
        { ...released, events: events.slice(0, -1) },
        { ...released, attempt: { ...released.attempt, lastSequence: later.sequence } },
        { ...released, attempt: { ...released.attempt, completion: { ...saved, outcome: later.outcome } } },
        { ...released, attempt: { ...released.attempt, completion: { ...saved, occurredAt: saved.occurredAt - 1 } } },
      ]) {
        await assert.rejects(open([{ revision: 4, execution: bad }]));
        await assert.rejects(live.store.commit(3, { revision: 4, execution: bad }, audit));
        await assert.rejects(store.commitReleasedAttempt(prior.revision, bad, 'confirmed', audit));
        assert.deepEqual(await live.store.read(taskId), { revision: 3, execution: running });
        assert.deepEqual(await live.audit(), []);
        assert.deepEqual(await store.readAttempt(intent), prior);
        assert.deepEqual(await store.read(taskId), baseline);
        assert.deepEqual(await h.audit(), [audit]);
        assert.equal(await store.launchBlocked(intent), false);
      }
      await store.commitReleasedAttempt(prior.revision, conflict, 'confirmed', audit);
      const after = await store.readAttempt(intent);
      assert.ok(after);
      assert.deepEqual(after.execution.events, [...events, later]);
      assert.deepEqual(after.execution.attempt.completion, saved);
      assert.equal(after.execution.evidenceConflict, true);
      assert.equal(await store.launchBlocked(intent), true);
      await store.commitReleasedAttempt(after.revision, conflict, 'confirmed', audit);
      assert.deepEqual(await h.audit(), [audit, audit]);
    });

    test('after rollover, history CAS only appends evidence and keeps confirmation', async t => {
      const h = await open([{ revision: 4, execution: released }]);
      t.after(() => h.close?.());
      const { store } = h;
      const prior = await store.readAttempt(intent);
      assert.ok(prior);
      await store.commitReleasedAttempt(prior.revision, released, 'confirmed', audit);
      await assert.rejects(store.commit(4, { revision: 5, execution: {
        ...released, task: { ...released.task, attemptId: next.attempt.id },
      } }, audit));
      await store.commit(4, { revision: 5, execution: next }, audit);
      const confirmed = await store.readAttempt(intent);
      assert.ok(confirmed);
      await assert.rejects(store.commit(5, { revision: 6, execution: released }, audit));
      await assert.rejects(store.commitReleasedAttempt(confirmed.revision - 1, contradictory, 'confirmed', audit));
      await store.commitReleasedAttempt(confirmed.revision, contradictory, 'confirmed', audit);
      const saved = await store.readAttempt(intent);
      assert.ok(saved);
      await store.commitReleasedAttempt(saved.revision, contradictory, 'confirmed', audit);
      await assert.rejects(store.commitReleasedAttempt(saved.revision, contradictory, 'pending', audit));
      await assert.rejects(store.commitReleasedAttempt(saved.revision,
        { ...contradictory, evidenceConflict: undefined }, 'confirmed', audit));
      await assert.rejects(store.commitReleasedAttempt(saved.revision,
        { ...contradictory, exitEvidence: undefined, exitReports: [] }, 'confirmed', audit));
      assert.deepEqual(saved.execution, contradictory);
      assert.deepEqual(await store.readAttempt(intent), saved);
      assert.deepEqual(await store.read(taskId), { revision: 5, execution: next });
      assert.equal((await h.audit()).length, 3);
    });

    test('released unbound IDs remain allocated after the Task advances', async t => {
      const h = await open([{ revision: 4, execution: fixture.releasedWithoutIntent }]);
      t.after(() => h.close?.());
      const { store } = h;
      await store.commit(4, { revision: 5, execution: next }, audit);
      await assert.rejects(store.commit(0, { revision: 1, execution: fixture.sameAttemptOnOtherTask }, audit));
      await assert.rejects(store.commit(0, { revision: 1, execution: fixture.sameReservationOnOtherAttempt }, audit));
      assert.deepEqual(await store.read(taskId), { revision: 5, execution: next });
      assert.deepEqual(await h.audit(), [audit]);
    });

    test('lost responses expose complete commits and replay adds no audit', async t => {
      const h = await open([{ revision: 3, execution: running }]);
      t.after(() => h.close?.());
      const { store } = h;
      h.loseNextResponse('commit');
      await assert.rejects(store.commit(3, { revision: 4, execution: released }, audit));
      assert.deepEqual(await store.read(taskId), { revision: 4, execution: released });
      const saved = await store.readAttempt(intent);
      assert.ok(saved);
      assert.deepEqual(saved.execution, released);
      await store.commit(4, { revision: 5, execution: released }, audit);
      assert.equal((await store.read(taskId))?.revision, 4);

      h.loseNextResponse('attempt');
      await assert.rejects(store.commitReleasedAttempt(saved.revision, released, 'confirmed', audit));
      const confirmed = await store.readAttempt(intent);
      assert.ok(confirmed);
      assert.equal(confirmed.gateRelease, 'confirmed');
      await store.commitReleasedAttempt(confirmed.revision, confirmed.execution, 'confirmed', audit);
      assert.deepEqual(await store.readAttempt(intent), confirmed);
      assert.equal((await h.audit()).length, 2);
    });
  });
}
