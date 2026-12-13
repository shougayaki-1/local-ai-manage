// Independent acceptance for #37. Run from repository root:
// node --test test/integration/recovery-independent.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { OwnershipGate } from '../../src/v2/execution-ownership/gate.ts';
import { fakeRun } from '../../src/v2/fakes.ts';
import { reserveTask, requeueTask } from '../../src/v2/lifecycle.ts';
import { planContinuation, reconcileSession } from '../../src/v2/session-recovery/index.ts';
import { admissionFor } from '../../src/v2/sqlite/database.ts';
import { SQLiteExecutionStore } from '../../src/v2/sqlite/store.ts';
import { supervisorChecks } from '../../src/v2/supervisor/delivery.ts';
import { SQLiteSupervisorJournal } from '../../src/v2/supervisor/sqlite-journal.ts';
import { nonReentrant, WorkerSupervisor } from '../../src/v2/supervisor/supervisor.ts';
import { fixtureChecks } from '../fixtures/execution-ownership.ts';
import { attempt, checkpoint, complete, gateValue, header, id, ownedFixture, reservation, savedSession, spec } from '../fixtures/owned.ts';

const startedSession = { ...header, kind: 'session', session: { ...savedSession, status: 'active' } };
const interrupted = { kind: 'interrupted' };
const native = { ...spec, attemptId: id(801), reservationId: id(802), fence: 'fresh-fence',
  intent: { kind: 'native_resume', sessionId: savedSession.id } };
const prompt = { kind: 'fresh', prompt: 'synthetic only' };

async function laboratory(t) {
  const root = mkdtempSync(join(tmpdir(), 'recovery-acceptance-'));
  const seed = ownedFixture(t);
  const { audit, currentOwner: owner, goodFacts } = seed;
  const repo = seed.intent.repositoryId;
  const dbPath = join(root, 'domain.sqlite');
  const journalPath = join(root, 'supervisor.sqlite');
  const clock = { now: () => 124 };
  const state = { launches: 0, lost: false, proof: false, facts: goodFacts, now: 111 };
  const host = {
    boot: 'test-boot',
    spawn(key, run) {
      const runner = fakeRun();
      runner.complete(null);
      const pid = ++state.launches + 30;
      return { identity: { ...key, pid, group: pid }, activate: () => {}, abandon: () => {},
        acknowledged: state.lost ? Promise.reject(new Error('lost-start-ack'))
          : Promise.resolve({ effectiveRoute: run.route, run: runner.run }),
        exited: Promise.resolve({ code: 0, signal: null }) };
    },
    inspect: async () => ({ status: 'empty', members: [] }), requestStop: () => assert.fail(),
  };
  const open = mode => {
    const store = new SQLiteExecutionStore(dbPath);
    const journal = new SQLiteSupervisorJournal(journalPath, mode);
    const gate = new OwnershipGate(store.ledger, supervisorChecks(fixtureChecks().checks, journal));
    const deps = { gate, store, inbox: store, withAdmission: nonReentrant(admissionFor(dbPath)),
      dispatchFacts: () => state.facts, repositoryIdFor: seed.deps.repositoryIdFor };
    const supervisor = new WorkerSupervisor({ deps, journal, host, clock: { now: () => state.now },
      external: { verify: async record => record.decision?.kind === 'revoked' ? 'no_effects'
        : state.proof ? 'terminated_and_reconciled' : 'unknown' } });
    return { deps, journal, supervisor, gate, store };
  };
  const io = open('create');
  const close = () => { io.store.close(); io.journal.close(); };
  const reopen = () => { close(); Object.assign(io, open('open')); io.store.verify(); io.journal.verify(); };
  t.after(() => { close(); rmSync(root, { recursive: true, force: true }); });
  io.store.ledger.initialize(repo, owner);
  gateValue(io.gate.resume(repo, owner));
  const intent = { ...seed.intent, gateRunId: gateValue(io.gate.reserve(repo, owner)) };
  await io.store.commit(0, { revision: 1, execution: seed.execution }, audit);
  const facts = { ...goodFacts, capabilities: [...goodFacts.capabilities,
    { ...goodFacts.capabilities[0], id: id(803), operation: 'native_resume' }] };
  const plan = (overrides = {}, target = { previous: intent, spec: native }, observe) => planContinuation({
    deps: io.deps, journal: io.journal, clock, observe: observe ?? (binding => ({
      binding, facts, currentPolicyRevision: spec.scope.policyRevision, observedAt: 122, validUntil: 140,
      evidenceRef: 'current-approval', reason: { kind: 'human_recovery', actorId: 'human' },
      session: savedSession, ...overrides,
    })),
  }, target);
  const recover = (feed, forIntent = intent) => reconcileSession(io, forIntent, audit, feed);
  const finish = async (outcome, seal) => {
    state.proof = true;
    await io.supervisor.start(intent, prompt, audit);
    await io.supervisor.ingest(intent, [startedSession, complete(outcome, 2)], audit, seal);
    assert.equal((await recover()).kind, 'settled');
  };
  return { io, intent, state, recover, facts, plan, finish, reopen, owner, repo, audit };
}

test('independent: lost start and gap survive two DB reopens, wrong sender and missing independent exit', async t => {
  const { io, intent, audit, state, recover, reopen, plan } = await laboratory(t);
  state.lost = true;
  await assert.rejects(io.supervisor.start(intent, prompt, audit), /lost-start-ack/);
  reopen();
  const { workerId, reservationId, attemptId, ownerEpoch, fence } = intent;
  const receipt = { workerId, reservationId, attemptId, ownerEpoch, fence, kind: 'started',
    launchIntent: intent, effectiveRoute: spec.route };
  const lostLaunch = { launch: async channel => ({ ...channel, receipt }) };
  for (const process of [{ nonce: 'old' }, { supervisor: 'other' }, { boot: 'previous' }, { pid: 90, group: 90 }]) {
    const bad = await recover({ launch: async ch => ({ ...ch, process: { ...ch.process, ...process }, receipt }) });
    assert.equal(bad.kind, 'hold');
    assert.equal(io.journal.history(intent).length, 0);
  }
  assert.equal((await recover(lostLaunch)).kind, 'hold');
  await io.supervisor.ingest(intent, [complete(interrupted, 3)], audit);
  const load = async (ch, sequence) => ({ ...ch, event: sequence === 1 ? startedSession
    : { ...header, kind: 'progress', sequence, messageRef: 'gap-filled' } });
  assert.equal((await recover({ event: load })).kind, 'hold');
  assert.equal((await io.store.readAttempt(intent)).execution.reservation.status, 'reconciling');
  assert.equal(gateValue(io.gate.status(intent.repositoryId)).run.id, intent.gateRunId);
  assert.equal(await io.store.launchBlocked({ ...intent, attemptId: native.attemptId }), true);
  assert.equal((await plan()).kind, 'hold');
  reopen();
  state.proof = true;
  assert.equal((await recover({ event: load })).kind, 'settled');
  reopen();
  assert.equal((await io.store.readAttempt(intent)).gateRelease, 'confirmed');
  assert.equal(io.store.pending().length + io.journal.pending(intent).length, 0);
  assert.equal((await plan()).kind, 'recommend');
  assert.equal(state.launches, 1);
});

test('independent: pre-bind cancellation remains irreversible and does not imply a native continuation', async t => {
  const { io, intent, audit, state, recover, reopen, plan } = await laboratory(t);
  await io.supervisor.cancel(intent, audit);
  reopen();
  assert.equal((await recover()).kind, 'settled');
  assert.equal((await plan()).kind, 'hold');
  await assert.rejects(io.supervisor.start(intent, prompt, audit));
  assert.equal(state.launches, 0);
});

test('independent: recovery never promotes ambiguous, safety, billing or auth evidence to a quota retry', async t => {
  for (const kind of ['content_safety', 'copyright_filter', 'billing_blocked', 'auth_error', 'unknown_agent_error']) {
    const { state, finish, plan, reopen } = await laboratory(t);
    await finish({ kind: 'failed', error: { kind, evidence: kind === 'unknown_agent_error' ? 'unknown' : 'structured',
      diagnosticRef: 'not-a-quota-grant' } });
    reopen();
    assert.equal((await plan({ reason: { kind: 'quota_recovered' } })).kind, 'hold');
    assert.equal((await plan()).kind, 'hold');
    assert.equal(state.launches, 1);
  }
});

test('independent: quota requires the actual window, not a stale or reset-only estimate', async t => {
  const { state, finish, facts, plan, reopen } = await laboratory(t);
  const original = facts.backend.observations[0];
  await finish({ kind: 'failed', error: { kind: 'quota_limited', evidence: 'structured',
    poolId: original.poolId, resetsAt: 120, diagnosticRef: 'window' } });
  reopen();
  const check = async patch => (await plan({ reason: { kind: 'quota_recovered' }, facts: { ...facts,
    backend: { ...facts.backend, observations: [{ ...original, observedAt: 121, sequence: 8, ...patch }] } } })).kind;
  for (const patch of [{ observedAt: 119 }, { observedAt: 123 }, { validUntil: 124 }, { topologyRevision: 2 },
    { status: 'limited', resetsAt: 123 }, { poolId: id(850) }, { status: 'unknown' }]) {
    assert.equal(await check(patch), 'hold');
  }
  assert.equal(await check({}), 'recommend');
  assert.equal(state.launches, 1);
});

test('independent: no binding or current permission means hold, even for authentic saved sessions', async t => {
  const { state, finish, facts, plan, reopen, io, intent } = await laboratory(t);
  await finish(interrupted);
  reopen();
  const before = await io.store.read(intent.taskId);
  assert.equal((await plan({}, undefined, () => null)).kind, 'hold');
  for (const patch of [{ ownerEpoch: 'different-owner' }, { projectPaused: true }, { requiredApprovals: [
    { operation: 'implement', category: 'permission', diff: spec.diff }] },
    { backend: { ...facts.backend, profile: { ...facts.backend.profile, status: 'expired' } } },
    { backend: { ...facts.backend, profile: { ...facts.backend.profile, generation: 3 } } },
    { backend: { ...facts.backend, identity: { ...facts.backend.identity, billingScope: 'other' } } }]) {
    assert.equal((await plan({ facts: { ...facts, ...patch } })).kind, 'hold');
  }
  for (const patch of [{ createdBy: id(860) }, { id: id(867) }, { nativeId: 'different' },
    { namespace: 'moved' }, { taskId: id(869) }, { route: { ...spec.route, model: 'different' } }]) {
    assert.equal((await plan({ session: { ...savedSession, ...patch } })).kind, 'hold');
  }
  assert.equal((await plan()).kind, 'recommend');
  assert.deepEqual(await io.store.read(intent.taskId), before);
  assert.equal(state.launches, 1);
});

test('independent: same-ID seal replacement, missing evidence and stale approval block handoff', async t => {
  const { state, finish, facts, plan, reopen, intent } = await laboratory(t);
  await finish({ kind: 'candidate', checkpointId: checkpoint.id }, checkpoint);
  reopen();
  const request = { previous: intent, spec: { ...native, stage: 'repair', diff: checkpoint.diff,
    intent: { kind: 'handoff', checkpointId: checkpoint.id } } };
  const decision = { checkpoint, handoffActorId: 'human', facts: { ...facts, observedDiff: checkpoint.diff },
    reason: { kind: 'repair', verification: { checkpointId: checkpoint.id, scope: checkpoint.scope, diff: checkpoint.diff,
      verdict: 'failed', evidenceRef: 'actual-failure' } } };
  for (const invalid of [{ checkpoint: { ...checkpoint, artifactDigest: 'altered' } },
    { checkpoint: { ...checkpoint, remainingWork: [] } }, { checkpoint: null }, { handoffActorId: null },
    { validUntil: 123 }, { currentPolicyRevision: 8 }]) {
    assert.equal((await plan({ ...decision, ...invalid }, request)).kind, 'hold');
  }
  const result = await plan(decision, request);
  assert.equal(result.kind, 'recommend');
  assert.deepEqual(result.continuation, { kind: 'handoff', authorized: true, checkpoint });
  assert.equal(JSON.stringify(result).includes(savedSession.nativeId), false);
  assert.equal(state.launches, 1);
});

test('independent: exact native resume, separate durable second attempt, late wrong-source evidence held', async t => {
  const { state, facts, finish, io, recover, plan, reopen, intent, owner, repo, audit } = await laboratory(t);
  await finish(interrupted);
  const recommended = await plan();
  assert.equal(recommended.kind, 'recommend');
  assert.equal(state.launches, 1);
  const snapshot = await io.store.read(intent.taskId);
  const job = { ...intent, attemptId: native.attemptId, reservationId: native.reservationId,
    gateRunId: gateValue(io.gate.reserve(repo, owner)), fence: native.fence };
  state.facts = { ...facts, continuation: recommended.continuation };
  const execution = reserveTask(requeueTask(snapshot.execution.task, 'human_recovery'),
    { ...attempt, spec: native, id: native.attemptId, number: 2 },
    { ...reservation, id: native.reservationId, attemptId: native.attemptId, ownerEpoch: owner.epoch, fence: native.fence },
    state.facts);
  await io.store.commit(snapshot.revision, { revision: snapshot.revision + 1, execution }, audit);
  const input = { kind: 'native_resume', nativeId: savedSession.nativeId, prompt: 'synthetic' };
  await assert.rejects(io.supervisor.start(job, { ...input, nativeId: 'wrong' }, audit));
  assert.equal(state.launches, 1);
  await io.supervisor.start(job, input, audit);
  await io.supervisor.ingest(job, [{ ...complete(interrupted), attemptId: job.attemptId }], audit);
  assert.equal((await recover({}, job)).kind, 'settled');
  reopen();
  const active = await io.store.read(job.taskId);
  const fresh = { ...native, attemptId: id(891), reservationId: id(892), fence: 'third' };
  const target = { previous: job, sessionOrigin: intent, spec: fresh };
  assert.equal((await plan({}, target)).kind, 'recommend');
  assert.equal((await plan({}, { ...target, sessionOrigin: { ...intent, ownerEpoch: 'stale' } })).kind, 'hold');
  assert.equal((await recover({}, { ...intent, ownerEpoch: 'stale' })).kind, 'hold');
  await io.supervisor.ingest(intent, [{ ...header, kind: 'progress', messageRef: 'late-disagreement' }], audit);
  assert.equal((await recover()).kind, 'hold');
  assert.equal((await plan({}, target)).kind, 'hold');
  assert.deepEqual(await io.store.read(job.taskId), active);
  assert.equal(state.launches, 2);
});

test('independent: all accepted events, launch, exit and seal must still be visible in the retained journal', async t => {
  const { finish, io, intent, plan, facts, state } = await laboratory(t);
  await finish({ kind: 'candidate', checkpointId: checkpoint.id }, checkpoint);
  const request = { previous: intent, spec: { ...native, stage: 'repair', diff: checkpoint.diff,
    intent: { kind: 'handoff', checkpointId: checkpoint.id } } };
  const input = { checkpoint, handoffActorId: 'owner', facts: { ...facts, observedDiff: checkpoint.diff },
    reason: { kind: 'repair', verification: { checkpointId: checkpoint.id, scope: checkpoint.scope,
      diff: checkpoint.diff, verdict: 'failed', evidenceRef: 'independent' } } };
  const history = io.journal.history.bind(io.journal);
  for (const missing of ['started', 'session', 'complete', 'exit_confirmed', 'seal']) {
    io.journal.history = key => history(key).filter(v => v.report.kind !== missing).map(item =>
      missing === 'seal' ? { ...item, checkpoint: undefined } : item);
    assert.equal((await plan(input, request)).kind, 'hold', missing);
  }
  io.journal.history = history;
  assert.equal((await plan(input, request)).kind, 'recommend');
  assert.equal(state.launches, 1);
});

test('independent: loss after a real archive replay commit resumes from the new cursor, never launches again', async t => {
  const { io, recover, reopen, intent, state, audit } = await laboratory(t);
  await io.supervisor.start(intent, prompt, audit);
  await io.supervisor.ingest(intent, [complete(interrupted, 3)], audit);
  state.proof = true;
  const seen = [];
  const feed = { event: async (channel, seq) => {
    seen.push(seq);
    return { ...channel, event: { ...header, sequence: seq, kind: 'progress', messageRef: String(seq) } };
  } };
  const ingest = io.supervisor.ingest.bind(io.supervisor);
  io.supervisor.ingest = async (...args) => { await ingest(...args); throw new Error('lost response'); };
  assert.equal((await recover(feed)).kind, 'hold');
  assert.deepEqual(seen, [1]);
  reopen();
  assert.equal((await recover(feed)).kind, 'settled');
  assert.deepEqual(seen, [1, 2]);
  const final = await io.store.readAttempt(intent);
  assert.deepEqual(final.execution.events.map(e => e.sequence), [1, 2, 3]);
  assert.equal(final.gateRelease, 'confirmed');
  assert.equal(state.launches, 1);
});
