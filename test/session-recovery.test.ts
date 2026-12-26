import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { DispatchFacts } from '../src/v2/authority.ts';
import { Evidence } from '../src/v2/codex/evidence.ts';
import { OwnershipGate } from '../src/v2/execution-ownership/gate.ts';
import { fakeRun } from '../src/v2/fakes.ts';
import { requeueTask, reserveTask, type AgentEvent } from '../src/v2/lifecycle.ts';
import type { ExecutionOutcome, RunSpec } from '../src/v2/model.ts';
import {
  planContinuation, reconcileSession, type RecoveryBinding, type RecoveryFeed, type RecoveryObservation,
} from '../src/v2/session-recovery/index.ts';
import { admissionFor } from '../src/v2/sqlite/database.ts';
import { SQLiteExecutionStore } from '../src/v2/sqlite/store.ts';
import { supervisorChecks } from '../src/v2/supervisor/delivery.ts';
import type { Inventory, ProcessHost } from '../src/v2/supervisor/ports.ts';
import { SQLiteSupervisorJournal } from '../src/v2/supervisor/sqlite-journal.ts';
import { nonReentrant, WorkerSupervisor } from '../src/v2/supervisor/supervisor.ts';
import { fixtureChecks } from './fixtures/execution-ownership.ts';
import {
  attempt, capability, checkpoint, complete, gateValue, header, id, ownedFixture, reservation, savedSession, spec,
} from './fixtures/owned.ts';

const interrupted = { kind: 'interrupted' } as const;
const active = { ...savedSession, status: 'active' } as const;
const sessionEvent = { ...header, kind: 'session', session: active } as const;
const input = { kind: 'fresh', prompt: 'fixture' } as const;
const next: RunSpec = { ...spec, attemptId: id(71), reservationId: id(72), fence: 'new',
  intent: { kind: 'native_resume', sessionId: savedSession.id } };
const repair: RunSpec = { ...next, diff: checkpoint.diff, intent: { kind: 'handoff', checkpointId: checkpoint.id }, stage: 'repair' };
const verdict = { checkpointId: checkpoint.id, scope: checkpoint.scope, diff: checkpoint.diff,
  evidenceRef: 'independent-failure', verdict: 'failed' } as const;

async function setup(t: TestContext) {
  const seed = ownedFixture(t);
  const { audit, goodFacts, currentOwner, execution } = seed;
  const repo = seed.intent.repositoryId;
  const dir = mkdtempSync(join(tmpdir(), 'session-recovery-'));
  const path = join(dir, 'domain.db');
  const sim = { launches: 0, inventory: 'empty' as Inventory['status'], proof: true, loseStart: false };
  let facts: DispatchFacts = goodFacts;
  function open(mode: 'open' | 'create') {
    const store = new SQLiteExecutionStore(path);
    const journal = new SQLiteSupervisorJournal(join(dir, 'journal.db'), mode);
    const gate = new OwnershipGate(store.ledger, supervisorChecks(fixtureChecks().checks, journal));
    const deps = { store, gate, inbox: store, withAdmission: nonReentrant(admissionFor(path)),
      repositoryIdFor: seed.deps.repositoryIdFor, dispatchFacts: () => facts };
    const host: ProcessHost = {
      boot: 'boot',
      spawn(key, binding) {
        sim.launches++;
        const agent = fakeRun();
        agent.complete(null);
        return { identity: { ...key, pid: 10, group: 10 }, activate() {}, abandon() {},
          exited: Promise.resolve({ code: 0, signal: null }),
          acknowledged: sim.loseStart ? Promise.reject(new Error('lost'))
            : Promise.resolve({ effectiveRoute: binding.route, run: agent.run }) };
      },
      inspect: async () => ({ status: sim.inventory, members: sim.inventory === 'orphan' ? [10] : [] }),
      requestStop: () => assert.fail(),
    };
    const supervisor = new WorkerSupervisor({ deps, journal, host, clock: { now: () => 110 },
      external: { verify: async () => sim.proof ? 'terminated_and_reconciled' : 'unknown' } });
    return { store, journal, gate, deps, supervisor };
  }
  const ports = open('create');
  function close() { ports.store.close(); ports.journal.close(); }
  t.after(() => { close(); rmSync(dir, { recursive: true, force: true }); });
  ports.store.ledger.initialize(repo, currentOwner);
  gateValue(ports.gate.resume(repo, currentOwner));
  const intent = { ...seed.intent, gateRunId: gateValue(ports.gate.reserve(repo, currentOwner)) };
  await ports.store.commit(0, { revision: 1, execution }, audit);
  const request = { previous: intent, spec: next };
  const observe = (binding: RecoveryBinding): RecoveryObservation => ({
    binding, currentPolicyRevision: spec.scope.policyRevision, observedAt: 115, validUntil: 135, evidenceRef: 'decision',
    reason: { kind: 'human_recovery', actorId: 'operator' }, session: savedSession,
    facts: { ...goodFacts, capabilities: [capability, { ...capability, id: id(73), operation: 'native_resume' }] },
  });
  const clock = { now: () => 120 };
  const plan = (override: (o: RecoveryObservation) => RecoveryObservation = o => o, target = request) =>
    planContinuation({ ...ports, clock, observe: b => override(structuredClone(observe(b))) }, target);
  const finish = async (outcome: ExecutionOutcome = interrupted) => {
    await ports.supervisor.start(intent, input, audit);
    await ports.supervisor.ingest(intent, [sessionEvent, complete(outcome, 2)], audit,
      outcome.kind === 'candidate' ? checkpoint : undefined);
    assert.equal((await reconcileSession(ports, intent, audit)).kind, 'settled');
  };
  return { ports, sim, intent, currentOwner, repo, audit, request, plan, clock, observe, finish, goodFacts,
    setFacts: (value: DispatchFacts) => { facts = value; },
    reopen: () => { close(); Object.assign(ports, open('open')); } };
}

test('authenticated cursor fills a gap from the retained Adapter stream; restart and redelivery do not start work', async t => {
  const { ports, sim, intent, audit, reopen, plan } = await setup(t);
  const producer = new Evidence(spec, { now: () => header.occurredAt });
  producer.emit({ kind: 'session', session: active });
  producer.emit({ kind: 'progress', messageRef: 'saved' });
  producer.finish(interrupted);
  await ports.supervisor.start(intent, input, audit);
  await ports.supervisor.ingest(intent, [(await producer.completion)!], audit);
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'hold');
  assert.equal((await plan()).kind, 'hold');
  reopen();
  const cursors: number[] = [];
  const result = await reconcileSession(ports, intent, audit, {
    event: async (channel, seq) => {
      cursors.push(seq);
      for await (const event of producer.replay(seq)) return { ...channel, event };
      return null;
    },
  });
  assert.equal(result.kind, 'settled');
  assert.deepEqual(cursors, [1, 2]);
  assert.equal(ports.store.pending().length, 0);
  assert.equal(ports.journal.pending(intent).length, 0);
  assert.equal((await ports.store.readAttempt(intent))?.gateRelease, 'confirmed');
  reopen();
  assert.deepEqual(await reconcileSession(ports, intent, audit), result);
  assert.equal((await plan()).kind, 'recommend');
  assert.equal(sim.launches, 1);
});

test('a foreign process, epoch, cursor or Attempt cannot supply missing evidence', async t => {
  const { ports, sim, intent, audit } = await setup(t);
  await ports.supervisor.start(intent, input, audit);
  await ports.supervisor.ingest(intent, [complete(interrupted, 2)], audit);
  for (const change of ['process', 'epoch', 'sequence', 'attempt', 'repo', 'receipt']) {
    const result = await reconcileSession(ports, intent, audit, {
      event: async channel => ({
        process: { ...channel.process, ...(change === 'process' && { nonce: 'other' }) },
        intent: { ...channel.intent, ...(change === 'epoch' && { ownerEpoch: 'other' }),
          ...(change === 'repo' && { repositoryId: '202' }) },
        event: { ...sessionEvent, ...(change === 'sequence' && { sequence: 2 }),
          ...(change === 'attempt' && { attemptId: next.attemptId }),
          ...(change === 'receipt' && { kind: 'exit_confirmed' }) } as AgentEvent,
      }),
    });
    assert.equal(result.kind, 'hold');
    assert.equal((await ports.store.readAttempt(intent))?.execution.attempt.lastSequence, 0);
    assert.equal(ports.journal.history(intent).length, 3);
  }
  assert.equal(sim.launches, 1);
});

test('unacknowledged start, orphan and missing independent exit proof never become a fresh retry', async t => {
  const { ports, sim, intent, audit, plan, request } = await setup(t);
  sim.loseStart = true;
  sim.inventory = 'orphan';
  await assert.rejects(ports.supervisor.start(intent, input, audit), /lost/);
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'hold');
  assert.equal((await plan()).kind, 'hold');
  sim.inventory = 'empty';
  sim.proof = false;
  const receipt = { attemptId: intent.attemptId, reservationId: intent.reservationId, workerId: intent.workerId,
    ownerEpoch: intent.ownerEpoch, fence: intent.fence, launchIntent: intent, kind: 'started' as const, effectiveRoute: spec.route };
  assert.equal((await reconcileSession(ports, intent, audit, {
    launch: async channel => ({ ...channel, receipt: { ...receipt, ownerEpoch: 'stale' } }),
  })).kind, 'hold');
  assert.equal((await ports.store.readAttempt(intent))?.execution.attempt.effectiveRoute, null);
  assert.equal((await reconcileSession(ports, intent, audit, {
    launch: async channel => ({ ...channel, receipt }),
  })).kind, 'hold');
  assert.deepEqual((await ports.store.readAttempt(intent))?.execution.attempt.effectiveRoute, spec.route);
  await ports.supervisor.ingest(intent, [sessionEvent, complete(interrupted, 2)], audit);
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'hold');
  sim.proof = true;
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'settled');
  assert.equal((await plan(undefined, { ...request, spec: { ...next, intent: { kind: 'fresh' } } })).kind, 'hold');
  assert.equal((await plan()).kind, 'recommend');
  assert.equal(sim.launches, 1);
});

test('native resume binds creator, actual identity, capability, permissions, fences and worktree', async t => {
  const { ports, intent, currentOwner, repo, audit, plan, request, finish, goodFacts } = await setup(t);
  await finish();
  const before = await ports.store.read(intent.taskId);
  const recommendation = await plan();
  assert.equal(recommendation.kind, 'recommend');
  assert.deepEqual(recommendation.continuation, { kind: 'native_resume', session: savedSession });
  assert.equal(recommendation.binding.snapshotRevision, before?.revision);
  for (const patch of [
    { id: id<'session'>(80) }, { createdBy: next.attemptId }, { taskId: id<'task'>(80) },
    { nativeId: 'different' }, { namespace: 'different' }, { status: 'unknown' as const }, { revision: 2 },
    { worktree: { ...spec.worktree, gitCommonDirIdentity: 'another' } },
  ]) assert.equal((await plan(o => ({ ...o, session: { ...savedSession, ...patch } }))).kind, 'hold');
  const backend = goodFacts.backend;
  for (const patch of [
    { projectEnabled: false }, { globallyPaused: true }, { projectPaused: true }, { ownerEpoch: 'stale' },
    { observedDiff: checkpoint.diff }, { capabilities: [capability] }, { observedWorktree: { ...spec.worktree, identity: 'moved' } },
    { backend: { ...backend, identity: { ...backend.identity, subject: 'other' } } },
    { backend: { ...backend, profile: { ...backend.profile, generation: 2 } } },
    { backend: { ...backend, profile: { ...backend.profile, accountId: id<'account'>(90) } } },
    { backend: { ...backend, spendAuthorized: false } },
  ]) assert.equal((await plan(o => ({ ...o, facts: { ...o.facts, ...patch } }))).kind, 'hold');
  for (const patch of [{ validUntil: 120 }, { observedAt: 121 }, { observedAt: 109 }, { currentPolicyRevision: 3 },
    { evidenceRef: '' }, { reason: { kind: 'human_recovery' as const, actorId: '' } }]) {
    assert.equal((await plan(o => ({ ...o, ...patch }))).kind, 'hold');
  }
  assert.equal((await plan(o => ({ ...o, binding: { ...o.binding, snapshotRevision: 0 } }))).kind, 'hold');
  assert.equal((await plan(undefined, { ...request, previous: { ...intent, repositoryId: '202' } })).kind, 'hold');
  gateValue(ports.gate.pause(repo, currentOwner));
  assert.equal((await plan()).kind, 'hold');
  gateValue(ports.gate.resume(repo, currentOwner));
  assert.deepEqual(await ports.store.read(intent.taskId), before);
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'settled');
});

test('handoff requires the accepted seal, exact artifact, explicit scoped actor and a failed verification', async t => {
  const { ports, intent, audit, plan, request, sim } = await setup(t);
  await ports.supervisor.start(intent, input, audit);
  await ports.supervisor.ingest(intent, [complete({ kind: 'candidate', checkpointId: checkpoint.id })], audit);
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'hold');
  assert.equal((await reconcileSession(ports, intent, audit, {
    seal: async channel => ({ ...channel, checkpoint: { ...checkpoint, attemptId: next.attemptId } }),
  })).kind, 'hold');
  assert.equal((await reconcileSession(ports, intent, audit, {
    seal: async channel => ({ ...channel, checkpoint }),
  })).kind, 'settled');
  const target = { ...request, spec: repair };
  const approved = (o: RecoveryObservation): RecoveryObservation => ({
    ...o, checkpoint, handoffActorId: 'operator', facts: { ...o.facts, observedDiff: checkpoint.diff },
    reason: { kind: 'repair', verification: verdict },
  });
  const good = await plan(approved, target);
  assert.equal(good.kind, 'recommend');
  assert.deepEqual(good.continuation, { kind: 'handoff', checkpoint, authorized: true });
  assert.equal(JSON.stringify(good).includes(savedSession.nativeId), false);
  for (const patch of [{ handoffActorId: '' }, { checkpoint: { ...checkpoint, remainingWork: ['changed'] } },
    { checkpoint: { ...checkpoint, artifactDigest: 'other' } }, { checkpoint: undefined },
    { reason: { kind: 'repair' as const, verification: { ...verdict, verdict: 'passed' as const } } }]) {
    assert.equal((await plan(o => ({ ...approved(o), ...patch }), target)).kind, 'hold');
  }
  const agentId = id<'agent'>(92);
  assert.equal(capability.route.backend.kind, 'remote');
  const profile = { ...capability.route.backend.profile, profileId: id<'authProfile'>(93), namespace: 'other-home' };
  const alt = { ...capability.route, agentId, backend: { ...capability.route.backend, profile } };
  const delegated = { ...target, spec: { ...repair, route: alt, sessionNamespace: profile.namespace } };
  assert.equal((await plan(approved, delegated)).kind, 'hold'); // route not authorized
  const different = await plan(o => {
    const grant = approved(o);
    const { facts } = grant;
    assert.equal(facts.backend.kind, 'remote');
    return { ...grant, facts: { ...facts, approvedRoute: alt, agent: { ...facts.agent, id: agentId },
      capabilities: [{ ...capability, route: alt }],
      backend: { ...facts.backend, profile: { ...facts.backend.profile, agentId, id: profile.profileId, namespace: profile.namespace } } } };
  }, delegated);
  assert.equal(different.kind, 'recommend');
  assert.deepEqual(different.continuation, good.continuation);
  assert.equal((await ports.store.read(intent.taskId))?.execution.task.repairsUsed, 0);
  assert.equal(sim.launches, 1);
});

for (const failure of ['content_safety', 'copyright_filter', 'unknown_agent_error', 'auth_error', 'billing_blocked'] as const) {
  test(failure + ' remains held even with an operator label; the saved session is retained', async t => {
    const { finish, plan, ports, intent, sim } = await setup(t);
    await finish({ kind: 'failed', error: { kind: failure, diagnosticRef: 'safe-reference',
      evidence: failure === 'unknown_agent_error' ? 'unknown' : 'structured' } });
    assert.deepEqual(await plan(), { kind: 'hold', reason: 'review' });
    assert.equal((await ports.store.read(intent.taskId))?.execution.task.sessionId, savedSession.id);
    assert.equal(sim.launches, 1);
  });
}

test('quota recovery needs a fresh independent measurement after reset on the exact exhausted route', async t => {
  const { finish, plan, goodFacts } = await setup(t);
  const backend = goodFacts.backend;
  const previous = backend.observations[0];
  await finish({ kind: 'failed', error: { kind: 'quota_limited', evidence: 'structured', poolId: previous.poolId,
    resetsAt: 113, diagnosticRef: 'limit' } });
  const recovered = (observedAt: number) => (o: RecoveryObservation): RecoveryObservation => ({
    ...o, reason: { kind: 'quota_recovered' }, facts: { ...o.facts, backend: { ...backend,
      observations: [{ ...previous, sequence: 2, observedAt }] } },
  });
  assert.equal((await plan()).kind, 'hold');
  assert.equal((await plan(recovered(110))).kind, 'hold');
  assert.equal((await plan(recovered(112))).kind, 'hold');
  assert.equal((await plan(recovered(116))).kind, 'hold');
  assert.equal((await plan(recovered(114))).kind, 'recommend');
});

test('lost Gate confirmation converges after reopening; pending delivery and another Run both block planning', async t => {
  const { ports, intent, audit, plan, reopen, sim } = await setup(t);
  await ports.supervisor.start(intent, input, audit);
  await ports.supervisor.ingest(intent, [sessionEvent, complete(interrupted, 2)], audit);
  const commit = ports.store.commitReleasedAttempt.bind(ports.store);
  ports.store.commitReleasedAttempt = async (...args) => {
    await commit(...args);
    throw new Error('lost confirmation response');
  };
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'hold');
  assert.equal((await ports.store.readAttempt(intent))?.gateRelease, 'confirmed');
  assert.ok(ports.journal.pending(intent).length);
  assert.equal((await plan()).kind, 'hold');
  reopen();
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'settled');
  assert.equal((await plan()).kind, 'recommend');
  const other = { ...intent, gateRunId: 'other', attemptId: id<'attempt'>(89), ownerEpoch: 'earlier' };
  ports.journal.transaction(other, tx => tx.append({ id: 'other', observedAt: 112,
    report: { ...sessionEvent, attemptId: other.attemptId } }));
  assert.equal((await plan()).kind, 'hold');
  assert.equal(sim.launches, 1);
});

test('second native continuation requires original saved creator; late conflict holds repo without rewinding current Task', async t => {
  const f = await setup(t);
  const { ports, repo, currentOwner, intent, audit, plan, finish, setFacts, goodFacts } = f;
  await finish();
  const recommendation = await plan();
  assert.equal(recommendation.kind, 'recommend');
  const current = await ports.store.read(intent.taskId);
  assert.ok(current);
  const gateRunId = gateValue(ports.gate.reserve(repo, currentOwner));
  const second = { ...intent, gateRunId, attemptId: next.attemptId, reservationId: next.reservationId, fence: next.fence };
  const continuationFacts = { ...goodFacts, continuation: recommendation.continuation,
    capabilities: [capability, { ...capability, id: id<'capability'>(73), operation: 'native_resume' as const }] };
  setFacts(continuationFacts);
  // Only this explicit Scheduler stand-in allocates/starts a second Attempt.
  const execution = reserveTask(requeueTask(current.execution.task, 'human_recovery'),
    { ...attempt, id: next.attemptId, number: 2, spec: next },
    { ...reservation, id: next.reservationId, attemptId: next.attemptId, ownerEpoch: currentOwner.epoch, fence: next.fence },
    continuationFacts);
  await ports.store.commit(current.revision, { revision: current.revision + 1, execution }, audit);
  await ports.supervisor.start(second, { kind: 'native_resume', nativeId: savedSession.nativeId, prompt: 'fixture' }, audit);
  await ports.supervisor.ingest(second, [{ ...complete(interrupted), attemptId: second.attemptId }], audit);
  assert.equal((await reconcileSession(ports, second, audit)).kind, 'settled');
  const target = { previous: second, spec: { ...next, attemptId: id<'attempt'>(81), reservationId: id<'reservation'>(82),
    fence: 'third' } };
  assert.equal((await plan(undefined, target)).kind, 'hold');
  const located = { ...target, sessionOrigin: intent };
  assert.equal((await plan(undefined, located)).kind, 'recommend');
  const unchanged = await ports.store.read(intent.taskId);
  ports.journal.transaction(intent, tx => tx.append({ id: 'late-conflict', observedAt: 112,
    report: { ...header, kind: 'progress', messageRef: 'contradicts-session' } }));
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'hold');
  assert.deepEqual(await ports.store.read(intent.taskId), unchanged);
  assert.equal((await ports.store.readAttempt(intent))?.execution.evidenceConflict, true);
  assert.ok(gateValue(ports.gate.status(repo)).reviewRequired);
  assert.equal((await plan(undefined, located)).kind, 'hold');
  assert.equal(f.sim.launches, 2);
});

test('a bounded pass cannot amplify a large cursor; missing events survive for a later pass', async t => {
  const { ports, intent, sim, audit } = await setup(t);
  await ports.supervisor.start(intent, input, audit);
  await ports.supervisor.ingest(intent, [complete(interrupted, 18)], audit);
  let reads = 0;
  const event: RecoveryFeed['event'] = async (channel, sequence) => {
    assert.equal(sequence, ++reads);
    return { ...channel, event: { ...header, kind: 'progress' as const, sequence, messageRef: 'step' } };
  };
  assert.equal((await reconcileSession(ports, intent, audit, { event })).kind, 'hold');
  assert.equal(reads, 16);
  assert.equal((await reconcileSession(ports, intent, audit, { event })).kind, 'settled');
  assert.equal(reads, 17);
  assert.equal(sim.launches, 1);
});

test('unknown side effects retain both reservations even after independent exit', async t => {
  const { ports, intent, audit, plan, repo } = await setup(t);
  await ports.supervisor.start(intent, input, audit);
  await ports.supervisor.ingest(intent, [sessionEvent, complete({ kind: 'unknown' }, 2)], audit);
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'hold');
  assert.equal((await ports.store.readAttempt(intent))?.execution.reservation.status, 'reconciling');
  assert.equal(gateValue(ports.gate.status(repo)).run?.id, intent.gateRunId);
  assert.equal((await plan()).kind, 'hold');
});

test('native resume cannot roll back to an older session revision reported at a newer stream cursor', async t => {
  const { ports, intent, audit, plan, reopen, sim } = await setup(t);
  await ports.supervisor.start(intent, input, audit);
  await ports.supervisor.ingest(intent, [
    { ...sessionEvent, session: { ...active, revision: 2 } },
    { ...sessionEvent, sequence: 2 },
    complete(interrupted, 3),
  ], audit);
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'settled');
  reopen();
  const before = await ports.store.read(intent.taskId);
  assert.equal(before?.execution.task.sessionId, savedSession.id);
  assert.deepEqual(await plan(), { kind: 'hold', reason: 'binding' });
  assert.deepEqual(await ports.store.read(intent.taskId), before);
  assert.equal(sim.launches, 1);
});

test('repeated and increasing session revisions allow only the latest measured revision', async t => {
  const { ports, intent, audit, plan, sim } = await setup(t);
  await ports.supervisor.start(intent, input, audit);
  await ports.supervisor.ingest(intent, [
    sessionEvent,
    { ...sessionEvent, sequence: 2 },
    { ...sessionEvent, sequence: 3, session: { ...active, revision: 2 } },
    complete(interrupted, 4),
  ], audit);
  assert.equal((await reconcileSession(ports, intent, audit)).kind, 'settled');
  assert.equal((await plan()).kind, 'hold');
  const measured = { ...savedSession, revision: 2 };
  const result = await plan(o => ({ ...o, session: measured }));
  assert.equal(result.kind, 'recommend');
  assert.deepEqual(result.continuation, { kind: 'native_resume', session: measured });
  assert.equal(sim.launches, 1);
});
