import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { reconcileOwnedLaunch, settleOwnedLaunch, startOwnedExecution } from '../src/v2/execution-ownership/coordinator.ts';
import { OwnershipGate } from '../src/v2/execution-ownership/gate.ts';
import { deferred, fakeRun, FakeClock, FakeExecutionStore } from '../src/v2/fakes.ts';
import type { Approval, Diff, Id } from '../src/v2/model.ts';
import { SQLitePublicationOutbox, checkAppend } from '../src/v2/publication/outbox.ts';
import type {
  GitHubPublication, Inspection, Publication, PublicationAuthority, PublicationOutbox,
  Publisher, RemotePull, Target,
} from '../src/v2/publication/ports.ts';
import { publishDraft } from '../src/v2/publication/publish.ts';
import { publishKey, refs } from '../src/v2/publication/remote.ts';
import { admissionFor } from '../src/v2/sqlite/database.ts';
import { SQLiteExecutionStore } from '../src/v2/sqlite/store.ts';
import { supervisorChecks } from '../src/v2/supervisor/delivery.ts';
import { SQLiteSupervisorJournal } from '../src/v2/supervisor/sqlite-journal.ts';
import { WorkerSupervisor } from '../src/v2/supervisor/supervisor.ts';
import { fixtureChecks } from './fixtures/execution-ownership.ts';
import { attemptId, checkpoint, complete, gateValue, id, ownedFixture, scope, taskId } from './fixtures/owned.ts';

const diff = { base: 'a'.repeat(40), head: 'b'.repeat(40), digest: 'sha256:' + 'c'.repeat(64) };
const seal = { ...checkpoint, diff };
const candidate = complete({ kind: 'candidate', checkpointId: seal.id });
const target = { operation: 'publish', category: 'security', diff } as const;
const grant = { id: id<'approval'>(77), scope, target, status: 'granted', revision: 1,
  actorId: 'owner', source: 'local', decidedAt: 106, expiresAt: 200 } as const satisfies Approval;
const policy: PublicationAuthority = {
  repositoryId: '101', issueExternalId: '1000', issueNumber: 1, publisherId: '30', baseRef: 'develop/v2',
  headPrefix: 'v2/publish/', canPublish: true, draftOnly: true, deploymentDisabled: true, activeGeneration: 1,
  currentPolicyRevision: scope.policyRevision, currentDiff: diff, requiredApprovals: [target], approvals: [grant],
  verification: { scope, checkpointId: seal.id, diff, evidenceRef: 'independent-report', verdict: 'passed' },
};
const job = { repositoryId: '101', taskId, attemptId };

class FakeOutbox implements PublicationOutbox {
  records: Publication[] = [];
  read(task: Id<'task'>) {
    assert.equal(task, taskId);
    return structuredClone(this.records.at(-1) ?? null);
  }
  pending() {
    const tip = this.read(taskId);
    return tip && tip.phase !== 'acknowledged' ? [tip.intent.job] : [];
  }
  append(expected: Publication | null, next: Publication) {
    assert.deepEqual(this.read(taskId), expected);
    checkAppend(expected, next);
    this.records.push(structuredClone(next));
  }
}

class GitHub implements GitHubPublication {
  calls: string[] = [];
  head: Diff | null = null;
  pulls: RemotePull[] = [];
  lose?: 'push' | 'draft';
  inspectHook?: (target: Target) => void;
  beforeSend?: () => void;
  async inspect(t: Target): Promise<Inspection> {
    this.inspectHook?.(t);
    const { repositoryId, issueExternalId, issueNumber, baseRef, headRef } = t;
    return structuredClone({ kind: 'complete', repositoryId, issueExternalId, issueNumber, baseRef,
      headRef, baseSha: diff.base, head: this.head, pulls: this.pulls });
  }
  async pushNewHead(t: Target, expected: null) {
    this.calls.push('push');
    this.beforeSend?.();
    assert.equal(this.head, expected);
    assert.deepEqual(t.diff, diff);
    assert.equal(t.headRef, 'v2/publish/' + publishKey('101', '1000', 1));
    this.head = structuredClone(t.diff);
    if (this.lose === 'push') throw new Error('response_lost');
  }
  async createDraft(t: Target, expected: string) {
    this.calls.push('draft');
    this.beforeSend?.();
    assert.equal(this.head?.head, expected);
    assert.equal(this.pulls.length, 0);
    this.pulls.push({ databaseId: '901', number: 100, repositoryId: '101', headRepositoryId: '101',
      authorId: '30', marker: t.marker, baseRef: t.baseRef, headRef: t.headRef, baseSha: diff.base,
      headSha: diff.head, state: 'open', draft: true });
    if (this.lose === 'draft') throw new Error('response_lost');
  }
}

function setup(t: TestContext) {
  const f = ownedFixture(t);
  const clock = new FakeClock(110);
  const github = new GitHub();
  let current = structuredClone(policy);
  const deps: Publisher = {
    store: f.store, gate: f.gate, withAdmission: f.deps.withAdmission, clock, github,
    current: () => current, withClearEvidence: (_intent, action) => action(), outbox: new FakeOutbox(),
  };
  const publish = () => publishDraft(deps, job);
  return { ...f, deps, clock, github, publish, change: (patch: Partial<PublicationAuthority>) => {
    current = { ...current, ...patch };
  } };
}

async function fixture(t: TestContext, settle = true) {
  const f = setup(t);
  // Bind the synthetic candidate to an immutable Git object pair, not the display labels of the shared fixture.
  const execution = structuredClone(f.execution);
  Object.assign(execution.attempt.spec, { diff: { ...diff, head: diff.base } });
  const store = new FakeExecutionStore([{ revision: 1, execution }]);
  const deps = { ...f, store, gate: f.gate, withAdmission: f.deps.withAdmission, repositoryIdFor: () => '101',
    dispatchFacts: () => ({ ...f.goodFacts, observedDiff: execution.attempt.spec.diff }) };
  f.deps.store = store;
  await startOwnedExecution(deps, f.intent, f.adapter, { kind: 'fresh', prompt: 'fixture' }, f.audit);
  await reconcileOwnedLaunch(deps, f.intent, { launch: f.started, exit: f.exited,
    completion: candidate, checkpoint: seal, observedAt: 105 }, f.audit);
  f.checks.observe({ processes: [], externalState: 'reconciled', fenced: ['v1','v2'], settledRunId: f.intent.gateRunId });
  if (settle) gateValue(await settleOwnedLaunch(deps, f.intent, f.audit));
  return { ...f, store, launch: deps };
}

test('stable key binds the physical Issue generation; same task delivery only writes a single Draft', async t => {
  const f = await fixture(t);
  const result = await f.publish();
  const { intent } = result;
  assert.equal(intent.key, publishKey('101', '1000', 1));
  assert.notEqual(intent.key, publishKey('10', '11000', 1));
  assert.notEqual(intent.key, publishKey('101', '1000', 2));
  assert.throws(() => publishKey('101', '01000', 1));
  assert.equal(result.phase, 'acknowledged');
  assert.deepEqual(result.pull, { databaseId: '901', number: 100 });
  assert.deepEqual(await f.publish(), result);
  assert.deepEqual(f.github.calls, ['push', 'draft']);
  const stored = await f.store.read(taskId);
  assert.equal(stored?.execution.task.status, 'review');
  assert.equal(stored?.execution.task.draftPrId, intent.draftPrId);
  assert.deepEqual(stored?.taskCommands?.map(c => c.kind), ['prepare', 'draft']);
  assert.equal('merge' in f.github, false);
});

test('authority is required for each category; stale or revoked decisions never authorize publication', async t => {
  for (const approvals of [[], [{ ...grant, target: { ...target, operation: 'implement' as const } }],
    [{ ...grant, status: 'revoked' as const }], [{ ...grant, expiresAt: 110 }],
    [{ ...grant, scope: { ...scope, policyRevision: 1 } }], [grant, { ...grant, status: 'stale' as const }]]) {
    const f = await fixture(t);
    f.change({ approvals });
    await assert.rejects(f.publish());
    assert.deepEqual(f.github.calls, []);
    assert.equal(f.deps.outbox.read(taskId), null);
  }
  const f = await fixture(t);
  f.change({ requiredApprovals: [target, { ...target, category: 'db' }] });
  await assert.rejects(f.publish(), /approval_required/);
  assert.equal((await f.store.read(taskId))?.execution.task.status, 'approval_required');
  f.change({ approvals: [grant, { ...grant, id: id<'approval'>(88), target: { ...target, category: 'db' } }] });
  assert.equal((await f.publish()).phase, 'acknowledged');
});

test('reject wrong repo, active generation, privileged publisher, unsuppressed deployment or changed verification', async t => {
  const f = await fixture(t);
  for (const patch of [{ repositoryId: '202' }, { currentPolicyRevision: 7 }, { activeGeneration: 2 },
    { deploymentDisabled: false }, { canPublish: false }, { draftOnly: false }, { baseRef: 'bad/.git' },
    { currentDiff: { ...diff, digest: 'changed' } }, { verification: { ...policy.verification, verdict: 'failed' as const } },
    { verification: { ...policy.verification, checkpointId: id<'checkpoint'>(99) } }]) {
    f.change({ ...policy, ...patch });
    await assert.rejects(f.publish());
  }
  assert.deepEqual(f.github.calls, []);
});

test('after remote lookup and again at each send, recheck the exact live binding', async t => {
  for (const patch of [{ requiredApprovals: [] }, { currentDiff: { ...diff, head: 'f'.repeat(40) } },
    { approvals: [{ ...grant, status: 'stale' as const }] }, { issueExternalId: '500' }, { baseRef: 'main' },
    { verification: { ...policy.verification, evidenceRef: 'different' } }, { canPublish: false }]) {
    const f = await fixture(t);
    f.github.inspectHook = () => { if (f.github.head) f.change(patch); };
    await assert.rejects(f.publish());
    assert.deepEqual(f.github.calls, ['push']);
  }
  const f = await fixture(t);
  f.github.inspectHook = () => f.clock.advance(90);
  await assert.rejects(f.publish());
  assert.deepEqual(f.github.calls, []);
});

test('unconfirmed Gate, a late conflict and a newly pending Supervisor delivery hold publication', async t => {
  const f = await fixture(t, false);
  await assert.rejects(f.publish(), /unsettled/);
  gateValue(await settleOwnedLaunch(f.launch, f.intent, f.audit));
  await reconcileOwnedLaunch(f.launch, f.intent, { launch: null, exit: null,
    completion: complete({ kind: 'unknown' }), observedAt: 106 }, f.audit);
  await assert.rejects(f.publish(), /unsettled/);
  assert.deepEqual(f.github.calls, []);
  const g = await fixture(t);
  g.github.inspectHook = () => { g.deps.withClearEvidence = () => { throw new Error('pending'); }; };
  await assert.rejects(g.publish(), /pending/);
  assert.deepEqual(g.github.calls, []);
});

test('ambiguous query, existing head, changed base, and ref creation races never overwrite a remote branch', async t => {
  const f = await fixture(t);
  const inspect = f.github.inspect.bind(f.github);
  f.github.inspect = async () => ({ kind: 'unknown' });
  await assert.rejects(f.publish(), /remote/);
  f.github.inspect = async () => { throw new Error('unavailable'); };
  await assert.rejects(f.publish(), /remote/);
  f.github.inspect = async t => ({ ...await inspect(t), baseSha: 'moved' });
  await assert.rejects(f.publish(), /remote/);
  f.github.inspect = inspect;
  f.github.head = diff;
  await assert.rejects(f.publish(), /remote/);
  assert.deepEqual(f.github.calls, []);
  f.github.head = null;
  f.github.beforeSend = () => { f.github.head = { ...diff, head: 'e'.repeat(40) }; };
  await assert.rejects(f.publish(), /response_unknown/);
  await assert.rejects(f.publish(), /remote/);
  assert.deepEqual(f.github.calls, ['push']);
  assert.deepEqual(f.github.head, { ...diff, head: 'e'.repeat(40) });
});

test('authoritative query must identify one exact open managed Draft, not just a successful mutation response', async t => {
  const f = await fixture(t);
  f.github.lose = 'draft';
  await assert.rejects(f.publish(), /response_unknown/);
  const exact = f.github.pulls[0]!;
  for (const patch of [{ authorId: '44' }, { marker: 'forged' }, { headSha: 'wrong' }, { baseSha: 'moved' },
    { baseRef: 'main' }, { headRef: 'wrong' }, { repositoryId: '404' }, { headRepositoryId: '404' },
    { state: 'closed' as const }, { state: 'merged' as const }, { draft: false }, { databaseId: '' }, { number: 0 }]) {
    f.github.pulls = [{ ...exact, ...patch }];
    await assert.rejects(f.publish(), /remote_pr/);
  }
  f.github.pulls = [exact, exact];
  await assert.rejects(f.publish(), /remote/);
  f.github.pulls = [];
  await assert.rejects(f.publish(), /draft_reconciliation/);
  assert.equal((await f.store.read(taskId))?.execution.task.status, 'publishing');
  f.github.pulls = [exact];
  assert.equal((await f.publish()).phase, 'acknowledged');
  assert.deepEqual(f.github.calls, ['push', 'draft']);
});

test('two publishers racing on the same preflight cannot consume the same outbox decision twice', async t => {
  const f = await fixture(t);
  const read = deferred<void>();
  const resume = deferred<void>();
  const inspect = f.github.inspect.bind(f.github);
  f.github.inspect = async target => {
    const result = await inspect(target);
    f.github.inspect = inspect;
    read.resolve();
    await resume.promise;
    return result;
  };
  const old = f.publish();
  await read.promise;
  assert.equal((await f.publish()).phase, 'acknowledged');
  resume.resolve();
  await assert.rejects(old, /conflict/);
  assert.deepEqual(f.github.calls, ['push', 'draft']);
});

async function sqlite(t: TestContext, mode?: 'create-clocked') {
  const f = setup(t);
  const dir = mkdtempSync(join(tmpdir(), 'publication-'));
  const { currentOwner, goodFacts, audit } = f;
  const { repositoryId } = job;
  const execution = structuredClone(f.execution);
  Object.assign(execution.attempt.spec, { diff: { ...diff, head: diff.base } });
  let dbPath = join(dir, 'execution.db');
  let journalPath = join(dir, 'journal.db');
  let outboxPath = join(dir, 'publication.db');
  function connect(create: boolean) {
    const store = new SQLiteExecutionStore(dbPath);
    const journal = new SQLiteSupervisorJournal(journalPath, create ? 'create' : 'open');
    const outbox = new SQLitePublicationOutbox(outboxPath, mode && !create ? 'open-clocked' : mode);
    const gate = new OwnershipGate(store.ledger, supervisorChecks(fixtureChecks().checks, journal));
    const withAdmission = admissionFor(dbPath);
    Object.assign(f.deps, { store, outbox, gate, withAdmission });
    // Fixture has a single Supervisor writer, using the same repo lane.
    f.deps.withClearEvidence = (intent, action) => {
      assert.equal(journal.read(intent)?.terminal?.kind, 'exit_confirmed');
      assert.deepEqual(journal.unresolved(repositoryId), []);
      return action();
    };
    return { store, journal, outbox, gate, withAdmission,
      close() { store.close(); journal.close(); outbox.close(); } };
  }
  let db = connect(true);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const { store, journal, gate } = db;
  store.ledger.initialize(repositoryId, currentOwner);
  gateValue(gate.resume(repositoryId, currentOwner));
  const intent = { ...f.intent, gateRunId: gateValue(gate.reserve(repositoryId, currentOwner)) };
  const deps = { store, inbox: store, gate, withAdmission: db.withAdmission, repositoryIdFor: () => repositoryId,
    dispatchFacts: () => ({ ...goodFacts, observedDiff: execution.attempt.spec.diff }) };
  let starts = 0;
  const supervisor = new WorkerSupervisor({ deps, journal, clock: f.clock,
    host: { boot: 'boot', spawn(key, spec) {
      starts++;
      const agent = fakeRun();
      agent.complete(null);
      return { identity: { ...key, pid: 10, group: 10 }, activate() {}, abandon() {},
        exited: Promise.resolve({ code: 0, signal: null }),
        acknowledged: Promise.resolve({ effectiveRoute: spec.route, run: agent.run }) };
    }, inspect: async () => ({ status: 'empty', members: [] }), requestStop: () => assert.fail() },
    external: { verify: async () => 'terminated_and_reconciled' } });
  await store.commit(0, { revision: 1, execution }, audit);
  await supervisor.start(intent, { kind: 'fresh', prompt: 'synthetic' }, audit);
  await supervisor.ingest(intent, [candidate], audit, seal);
  await supervisor.recover(intent, audit);
  gateValue(await settleOwnedLaunch(deps, intent, audit));
  await supervisor.replay(intent, audit);
  assert.deepEqual(journal.pending(intent), []);
  assert.deepEqual(store.pending(), []);
  assert.equal(starts, 1);
  return { ...f, db: () => db, path: outboxPath, reopen() {
    db.close();
    db = connect(false);
    db.store.verify();
  }, restore() {
    const archive = db.store.verify();
    db.close();
    // No producers. Paired restore, not a mix of partial snapshots.
    copyFileSync(journalPath, journalPath + '-copy');
    copyFileSync(outboxPath, outboxPath + '-copy');
    dbPath += '-copy';
    journalPath += '-copy';
    outboxPath += '-copy';
    db = connect(false);
    db.store.importSnapshot(archive);
    db.store.verify();
  } };
}

for (const loss of ['push', 'draft'] as const) {
  test('SQLite Supervisor → Domain → publisher: reconcile lost ' + loss + ' response after reopen and paired recovery', async t => {
    const f = await sqlite(t);
    f.github.lose = loss;
    await assert.rejects(f.publish(), /response_unknown/);
    assert.deepEqual(f.db().outbox.pending(), [job]);
    f.reopen();
    const before = f.db().outbox.read(taskId);
    assert.equal(before?.phase, loss === 'push' ? 'pushing' : 'creating');
    f.restore();
    const result = await f.publish();
    assert.equal(result.phase, 'acknowledged');
    assert.equal(result.intent.draftPrId, before?.intent.draftPrId);
    assert.deepEqual(f.db().outbox.pending(), []);
    assert.equal((await f.db().store.read(taskId))?.execution.task.status, 'review');
    assert.equal(f.db().store.outbox().filter(row => row.event.actorId === 'v2-publication').length, 2);
    f.reopen();
    assert.deepEqual(await f.publish(), result);
    assert.deepEqual(f.github.calls, ['push','draft']);
  });
}

test('SQLite: a crash after the local send marker but before dispatch never authorizes a replay', async t => {
  for (const cut of ['pushing', 'creating']) {
    const f = await sqlite(t);
    const { outbox } = f.db();
    const append = outbox.append.bind(outbox);
    outbox.append = (prior, value) => {
      append(prior, value);
      if (value.phase === cut) throw new Error('crash');
    };
    await assert.rejects(f.publish(), /crash/);
    f.reopen();
    await assert.rejects(f.publish(), /reconciliation/);
    assert.deepEqual(f.github.calls, cut === 'pushing' ? [] : ['push']);
    assert.equal(f.db().outbox.read(taskId)?.phase, cut);
    assert.equal((await f.db().store.read(taskId))?.execution.task.status, 'publishing');
  }
});

test('SQLite: every outbox commit boundary and Domain decision is restartable or safely held', async t => {
  for (const cut of ['intended', 'prepare', 'pushing', 'pushed', 'creating', 'draft', 'review', 'acknowledged']) {
    for (const after of [false, true]) {
      if (after && ['pushing', 'creating'].includes(cut)) continue; // uncertain sends covered separately
      const f = await sqlite(t);
      const { store, outbox } = f.db();
      const append = outbox.append.bind(outbox);
      const commit = store.commitTask.bind(store);
      const stop = (phase: string, committed: boolean) => {
        if (phase === cut && committed === after) throw new Error('stop');
      };
      outbox.append = (prev, entry) => {
        stop(entry.phase, false);
        append(prev, entry);
        stop(entry.phase, true);
      };
      store.commitTask = async (...args) => {
        const phase = args[2].kind === 'draft' ? 'review' : 'prepare';
        stop(phase, false);
        await commit(...args);
        stop(phase, true);
      };
      await assert.rejects(f.publish(), /stop/);
      f.reopen();
      assert.equal((await f.publish()).phase, 'acknowledged');
      assert.deepEqual(f.github.calls, ['push','draft']);
      assert.deepEqual(f.db().outbox.pending(), []);
      f.db().store.verify();
    }
  }
});

test('SQLite: mismatched PR identity after receipt, stale writer, conflicting issue generation and altered schema', async t => {
  const f = await sqlite(t);
  const { store } = f.db();
  const commit = store.commitTask.bind(store);
  store.commitTask = async (...args) => {
    if (args[2].kind === 'draft') throw new Error('stop');
    await commit(...args);
  };
  await assert.rejects(f.publish(), /stop/);
  f.reopen();
  const tip = f.db().outbox.read(taskId)!;
  assert.equal(tip.phase, 'draft');
  const other = new SQLitePublicationOutbox(f.path);
  t.after(() => other.close());
  const conflicting: Publication = { phase: 'intended', pull: null,
    audit: { ...tip.audit, reason: 'intended' }, intent: { ...tip.intent, draftPrId: id<'pullRequest'>(79),
      scope: { ...scope, taskId: id<'task'>(80) }, job: { ...job, taskId: id<'task'>(80) } } };
  assert.throws(() => other.append(null, conflicting), /busy/);
  assert.throws(() => other.append(null, tip), /conflict/);
  f.github.pulls[0] = { ...f.github.pulls[0]!, databaseId: '902' };
  await assert.rejects(f.publish(), /reconciliation/);
  assert.equal((await f.db().store.read(taskId))?.execution.task.status, 'publishing');
  const raw = new DatabaseSync(f.path);
  try { raw.exec('CREATE TRIGGER ignore_send BEFORE INSERT ON delivery BEGIN SELECT RAISE(IGNORE); END'); }
  finally { raw.close(); }
  assert.throws(() => other.read(taskId), /publication_schema/);
  await assert.rejects(f.publish(), /publication_schema/);
  assert.deepEqual(f.github.calls, ['push','draft']);
});

test('authority cannot change during the irreversible local claim, including a backwards clock jump', async t => {
  for (const change of ['backwards', 'expired', 'new-run', 'publisher-self-approval']) {
    const f = await fixture(t);
    const append = f.deps.outbox.append.bind(f.deps.outbox);
    f.deps.outbox.append = (before, entry) => {
      append(before, entry);
      if (entry.phase === 'pushed') f.clock.advance(5);
      if (entry.phase === 'creating') {
        if (change === 'backwards') f.deps.clock = new FakeClock(110);
        if (change === 'expired') f.clock.advance(100);
        if (change === 'new-run') gateValue(f.gate.reserve('101', f.currentOwner));
        if (change === 'publisher-self-approval') {
          f.change({ approvals: [{ ...grant, source: 'github', actorId: policy.publisherId }] });
        }
      }
    };
    await assert.rejects(f.publish());
    assert.deepEqual(f.github.calls, ['push']);
    assert.equal(f.deps.outbox.read(taskId)?.phase, 'creating');
  }
});

test('stale approval during receipt commit preserves the exact Draft without advancing to review', async t => {
  const f = await fixture(t);
  const append = f.deps.outbox.append.bind(f.deps.outbox);
  f.deps.outbox.append = (before, entry) => {
    append(before, entry);
    if (entry.phase === 'draft') f.clock.advance(100);
  };
  await assert.rejects(f.publish(), /publication_binding/);
  assert.equal(f.deps.outbox.read(taskId)?.phase, 'draft');
  assert.equal((await f.store.read(taskId))?.execution.task.status, 'publishing');
  f.change({ approvals: [{ ...grant, revision: 2, decidedAt: 210, expiresAt: 300 }] });
  assert.equal((await f.publish()).phase, 'acknowledged');
  assert.deepEqual(f.github.calls, ['push','draft']);
});

for (const phase of ['push', 'draft'] as const) {
  test('synchronous ' + phase + ' error after dispatch preserves the marker and reconciles without replay', async t => {
    const f = await fixture(t);
    // A port may dispatch synchronously before returning its response promise.
    const fail = () => { throw new Error('private adapter diagnostic'); };
    if (phase === 'push') {
      const push = f.github.pushNewHead.bind(f.github);
      f.github.pushNewHead = (...args) => { void push(...args); return fail(); };
    } else {
      const draft = f.github.createDraft.bind(f.github);
      f.github.createDraft = (...args) => { void draft(...args); return fail(); };
    }
    await assert.rejects(f.publish(), { message: 'publication_response_unknown' });
    const marker = f.deps.outbox.read(taskId);
    assert.equal(marker?.phase, phase === 'push' ? 'pushing' : 'creating');
    const inspect = f.github.inspect.bind(f.github);
    for (const unavailable of [fail, async () => fail(), async () => ({ kind: 'unknown' as const })]) {
      f.github.inspect = unavailable;
      await assert.rejects(f.publish(), { message: 'publication_response_unknown' });
      assert.deepEqual(f.deps.outbox.read(taskId), marker);
    }
    f.github.inspect = inspect;
    f.change({ approvals: [] });
    await assert.rejects(f.publish(), /publication_binding/);
    assert.deepEqual(f.deps.outbox.read(taskId), marker);
    f.change({ approvals: [grant] });
    assert.equal((await f.publish()).phase, 'acknowledged');
    assert.deepEqual(f.github.calls, ['push', 'draft']);
    assert.equal(f.github.pulls.length, 1);
  });
}

test('a synchronous preflight failure does not send or expose the GitHub port error', async t => {
  const f = await fixture(t);
  f.github.inspect = () => { throw new Error('private adapter diagnostic'); };
  await assert.rejects(f.publish(), { message: 'remote_reconciliation' });
  assert.equal(f.deps.outbox.read(taskId)?.phase, 'intended');
  assert.deepEqual(f.github.calls, []);
});

test('rolling the clock back cannot restore a publication grant observed expired before push', async t => {
  const f = await fixture(t);
  f.github.inspectHook = () => f.clock.advance(90);
  await assert.rejects(f.publish(), /publication_binding/);
  assert.equal(f.deps.outbox.read(taskId)?.phase, 'intended');
  f.github.inspectHook = undefined;
  f.deps.clock = new FakeClock(111);
  await assert.rejects(f.publish(), /publication_time/);
  assert.deepEqual(f.github.calls, []);
});

test('clock errors just before sending preserve the claim and redact diagnostics', async t => {
  const f = await fixture(t);
  const append = f.deps.outbox.append.bind(f.deps.outbox);
  f.deps.outbox.append = (before, entry) => {
    append(before, entry);
    if (entry.phase === 'pushing') f.deps.clock = { now() { throw Error('private clock diagnostic'); } };
  };
  await assert.rejects(f.publish(), { message: 'publication_time' });
  assert.equal(f.deps.outbox.read(taskId)?.phase, 'pushing');
  f.deps.clock = f.clock;
  await assert.rejects(f.publish(), /push_reconciliation/);
  assert.deepEqual(f.github.calls, []);
});

for (const afterPush of [false, true]) {
  test('SQLite clock survives expiry, reopen and paired restore after push=' + afterPush, async t => {
    const f = await sqlite(t, 'create-clocked');
    f.github.inspectHook = () => {
      if (!!f.github.head === afterPush) f.clock.advance(90);
    };
    await assert.rejects(f.publish(), /publication_binding/);
    const prior = f.db().outbox.read(taskId);
    assert.equal(prior?.phase, afterPush ? 'pushing' : 'intended');
    f.github.inspectHook = undefined;
    f.deps.clock = new FakeClock(111);
    for (const restart of [f.reopen, f.restore]) {
      restart();
      await assert.rejects(f.publish(), /publication_time/);
      assert.deepEqual(f.db().outbox.read(taskId), prior);
      assert.deepEqual(f.github.calls, afterPush ? ['push'] : []);
    }
    f.deps.clock = new FakeClock(200);
    await assert.rejects(f.publish(), /publication_binding/);
    f.change({ approvals: [{ ...grant, id: id<'approval'>(95), decidedAt: 200, expiresAt: 300 }] });
    assert.equal((await f.publish()).phase, 'acknowledged');
    assert.deepEqual(f.github.calls, ['push', 'draft']);
  });
}

test('clocked creation rejects legacy outboxes and shares the floor across live connections', async t => {
  const legacy = await sqlite(t);
  assert.throws(() => new SQLitePublicationOutbox(legacy.path, 'create-clocked'), /publication_not_empty/);
  assert.throws(() => new SQLitePublicationOutbox(legacy.path, 'open-clocked'), /publication_missing_clock/);
  legacy.reopen();
  assert.equal(legacy.db().outbox.observeTime, undefined);
  assert.equal((await legacy.publish()).phase, 'acknowledged');
  const f = await sqlite(t, 'create-clocked');
  const second = new SQLitePublicationOutbox(f.path);
  t.after(() => second.close());
  second.observeTime!(200);
  await assert.rejects(f.publish(), /publication_time/);
  assert.equal(f.db().outbox.read(taskId), null);
  assert.deepEqual(f.github.calls, []);
});

test('a slow clock commit at the send marker cannot carry an expired grant past final admission', async t => {
  const f = await sqlite(t, 'create-clocked');
  const box = f.db().outbox;
  const observe = box.observeTime!;
  Object.assign(box, { observeTime(now: number) {
    observe(now);
    if (box.read(taskId)?.phase === 'pushing') f.clock.advance(90);
  } });
  await assert.rejects(f.publish(), /publication_binding/);
  f.reopen();
  f.deps.clock = new FakeClock(111);
  await assert.rejects(f.publish(), /publication_time/);
  assert.deepEqual(f.github.calls, []);
});

for (const phase of ['pushing', 'creating']) {
  test('a second clock observation during final policy lookup fences ' + phase, async t => {
    const f = await sqlite(t, 'create-clocked');
    const second = new SQLitePublicationOutbox(f.path, 'open-clocked');
    t.after(() => second.close());
    const current = f.deps.current;
    f.deps.current = (...args) => {
      if (second.read(taskId)?.phase === phase) second.observeTime!(200);
      return current(...args);
    };
    await assert.rejects(f.publish(), /publication_time/);
    assert.deepEqual(f.github.calls, phase === 'pushing' ? [] : ['push']);
    assert.equal(second.read(taskId)?.phase, phase);
  });
}

test('clocked readers reject a missing clock or a floor behind the latest delivery', async t => {
  const f = await sqlite(t, 'create-clocked');
  await f.publish();
  const db = new DatabaseSync(f.path);
  try {
    db.exec('INSERT OR REPLACE INTO publication_clock VALUES(1,0)');
    assert.throws(() => f.db().outbox.pending(), /publication_time/);
    assert.throws(() => new SQLitePublicationOutbox(f.path, 'open-clocked'), /publication_time/);
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name='keep_clock'").get()!;
    db.exec('DROP TRIGGER keep_clock; DELETE FROM publication_clock; ' + trigger.sql);
    assert.throws(() => f.db().outbox.observeTime!(300), /publication_time/);
    assert.throws(() => new SQLitePublicationOutbox(f.path, 'open-clocked'), /publication_time/);
  } finally { db.close(); }
});

test('invalid clock mode cannot fall back to a legacy writer', () => {
  assert.throws(() => new SQLitePublicationOutbox(':memory:', '' as 'open-clocked'), /publication_mode/);
});

test('waiting for the final clock writer cannot extend a grant', async t => {
  const f = await sqlite(t, 'create-clocked');
  const box = f.db().outbox;
  const guarded = box.withSendClock!;
  const withSendClock: typeof guarded = (expected, tick, start) => {
    f.clock.advance(90);
    return guarded(expected, tick, start);
  };
  Object.assign(box, { withSendClock });
  await assert.rejects(f.publish(), /publication_binding/);
  f.reopen();
  f.deps.clock = new FakeClock(111);
  await assert.rejects(f.publish(), /publication_time/);
  assert.deepEqual(f.github.calls, []);
});

test('the send marker and clock are fenced only through synchronous dispatch, never the network wait', async t => {
  const f = await sqlite(t, 'create-clocked');
  const other = new DatabaseSync(f.path, { timeout: 0 });
  t.after(() => other.close());
  const active = deferred<void>(), response = deferred<void>();
  const push = f.github.pushNewHead.bind(f.github);
  let guarded = 0;
  f.github.beforeSend = () => {
    assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/);
    ++guarded;
  };
  f.github.pushNewHead = async (...args) => {
    await push(...args);
    active.resolve();
    await response.promise;
  };
  const pending = f.publish();
  try {
    await Promise.race([active.promise, pending]);
    assert.equal(guarded, 1);
    other.exec('BEGIN IMMEDIATE; ROLLBACK');
    assert.equal(f.db().outbox.read(taskId)?.phase, 'pushing');
  } finally { response.resolve(); }
  assert.equal((await pending).phase, 'acknowledged');
  assert.equal(guarded, 2);
  assert.deepEqual(f.github.calls, ['push', 'draft']);
});

test('explicit clocked reopen never creates an empty replacement on a missing path', t => {
  const dir = mkdtempSync(join(tmpdir(), 'clock-reopen-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'missing.db');
  assert.throws(() => new SQLitePublicationOutbox(path, 'open-clocked'), /publication_missing_clock/);
  assert.equal(existsSync(path), false);
});

test('a lost initial delivery cannot hide an unresolved push or free its Issue lane', async t => {
  for (const mode of [undefined, 'create-clocked'] as const) {
    const f = await sqlite(t, mode);
    f.github.lose = 'push';
    await assert.rejects(f.publish(), /response_unknown/);
    const box = f.db().outbox;
    const tip = box.read(taskId)!;
    const raw = new DatabaseSync(f.path);
    try {
      const trigger = raw.prepare("SELECT sql FROM sqlite_schema WHERE name='retain'").get()!;
      raw.exec("DROP TRIGGER retain; DELETE FROM delivery WHERE phase='intended'; " + trigger.sql);
    } finally { raw.close(); }
    const key = publishKey(tip.intent.target.repositoryId, tip.intent.target.issueExternalId, 2);
    const conflicting: Publication = { phase: 'intended', pull: null,
      audit: { ...tip.audit, reason: 'intended' }, intent: { ...tip.intent, key, generation: 2,
        target: { ...tip.intent.target, ...refs(key) }, draftPrId: id<'pullRequest'>(79),
        scope: { ...scope, taskId: id<'task'>(80) }, job: { ...job, taskId: id<'task'>(80) } } };
    assert.throws(() => box.append(null, conflicting), /publication_transition/);
    assert.throws(() => box.pending(), /publication_transition/);
    assert.deepEqual(f.github.calls, ['push']);
  }
});

test('reentrant writes on the dispatch connection cannot roll back its outer transaction', async t => {
  const f = await sqlite(t, 'create-clocked');
  const box = f.db().outbox;
  let fenced = 0;
  f.github.beforeSend = () => {
    assert.throws(() => box.observeTime!(500), /within a transaction/);
    ++fenced;
  };
  assert.equal((await f.publish()).phase, 'acknowledged');
  assert.equal(fenced, 2);
  assert.deepEqual(f.github.calls, ['push', 'draft']);
});
