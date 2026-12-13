import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { SchedulerDatabase } from '../src/v2/sqlite/database.ts';
import { Scheduler, type Policy } from '../src/v2/scheduler/index.ts';
import { RuntimeStatus } from '../src/v2/runtime-status/store.ts';
import { decodeSnapshot } from '../src/v2/runtime-status/decode.ts';
import { decodeActionMenu } from '../src/v2/runtime-status/decode-actions.ts';
import type { ActionGrant, ActionKind } from '../src/v2/runtime-status/actions-contract.ts';
import { authorDraft, briefStatus, confirmDraft, type Subject } from '../src/v2/runtime-status/synthetic-brief.ts';
import { syntheticRecord } from '../src/v2/runtime-status/synthetic-review.ts';
import { checkedArticles } from '../web/v2/runtime/review-materials.ts';
import { bulkKind } from '../web/v2/runtime/batch.ts';
import type { DemoFaults } from './fixtures/control-review.ts';
import { controlScenario } from './fixtures/runtime-controls.ts';
import { syntheticSources } from './fixtures/scheduler.ts';
import { sealed, verifyDiff, workspace } from './fixtures/control-projects.ts';

async function target() {
  const source = await syntheticSources({}, Date.now, true);
  const { c } = source;
  const spec = workspace(source).seed(c).spec;
  const { seal, body } = sealed(c, 2);
  const artifact = { ...seal.diff, checkpointId: seal.id, body };
  const verification = verifyDiff(seal, artifact);
  const independent = syntheticRecord(spec, seal, verification)!;
  const subject = { repositoryId: c.repo, spec, seal, verification, independent, artifact };
  const draft = authorDraft(subject)!;
  const confirmation = confirmDraft(subject, draft)!;
  return { subject, saved: { draft, confirmation } };
}

test('an author report, an explanation check, a code verdict and human permission are different records', async () => {
  const { subject: s, saved } = await target();
  const at = Date.now();
  assert.equal(briefStatus(s, null, at).status, 'not_generated');
  assert.equal(briefStatus(s, { ...saved, confirmation: null }, at).status, 'unverified');
  assert.equal(briefStatus(s, saved, at).status, 'verified');
  assert.equal(briefStatus(s, saved, s.spec.expiresAt).status, 'stale');
  assert.notEqual(saved.draft.author, saved.confirmation.by);
  assert.notEqual(saved.confirmation.by, s.independent.source);
  const renamed = structuredClone(saved);
  Object.assign(renamed.confirmation, { by: renamed.draft.author });
  assert.equal(briefStatus(s, renamed, at).status, 'stale');
  for (const mutate of [
    { checked: 'All tests passed' }, { before: '別の文言' }, { effect: '<img>' }, { suggestion: 'hold' },
    { image: { ...saved.draft.article.image, id: 'action' } }, { image: { kind: 'url', url: 'invalid' } },
    { image: { ...saved.draft.article.image, after: '0'.repeat(64) } },
  ]) {
    const changed = structuredClone(saved);
    Object.assign(changed.draft.article, mutate);
    const hash = createHash('sha256').update(JSON.stringify(changed.draft.article)).digest('hex');
    changed.confirmation.contentHash = changed.draft.contentHash = hash;
    assert.equal(confirmDraft(s, changed.draft), null);
    assert.equal(briefStatus(s, changed, at).status, 'stale');
  }
});

test('exact repository, scope, attempt, worktree, seal, UTF-8 bytes, result, proof and expiry are bound', async () => {
  const { subject: s, saved } = await target();
  const wrong = 'f'.repeat(64);
  const mutations: Subject[] = [
    { ...s, repositoryId: '108' },
    ...['projectId', 'issueId', 'taskId', 'policyRevision'].map(k =>
      ({ ...s, spec: { ...s.spec, scope: { ...s.spec.scope, [k]: k === 'policyRevision' ? 8 : randomUUID() } } })),
    { ...s, spec: { ...s.spec, attemptId: s.spec.attemptId.replace(/.$/, '9') as typeof s.spec.attemptId } },
    { ...s, spec: { ...s.spec, worktree: { ...s.spec.worktree, identity: 'other' } } },
    { ...s, seal: { ...s.seal, revision: s.seal.revision + 1 } },
    { ...s, seal: { ...s.seal, status: 'superseded' } },
    { ...s, seal: { ...s.seal, diff: { ...s.seal.diff, head: wrong } } },
    { ...s, artifact: null },
    ...['checkpointId', 'base', 'head', 'digest', 'body'].map(k => ({ ...s, artifact: { ...s.artifact, [k]: wrong } })),
    { ...s, verification: { ...s.verification, verdict: 'failed' } },
    { ...s, verification: { ...s.verification, evidenceRef: wrong } },
    { ...s, independent: null },
    { ...s, independent: { ...s.independent, verificationId: wrong } },
    { ...s, spec: { ...s.spec, expiresAt: s.spec.expiresAt + 1 } },
  ];
  for (const other of mutations) assert.equal(briefStatus(other, saved, Date.now()).status, 'stale');
});

async function bench(t: TestContext, faults: DemoFaults = {}) {
  let now = Date.now();
  const f = await controlScenario(() => now, faults, { workbench: true });
  t.after(f.close);
  const grant: ActionGrant = { ...f.scope, capabilities: f.capabilities, authorized: () => true };
  const frame = () => f.display.read(f.scope);
  const menu = (access = grant) => decodeActionMenu(f.actions.menu(access), frame());
  const task = (index: number) => frame().tasks.find(t => t.projectId === f.scope.projects[index])!;
  const review = (index: number) => frame().reviews.find(r => r.taskId === task(index).id)!;
  function select(index: number, kind: ActionKind) {
    const { actions, cursor } = menu();
    const option = actions.find(o => o.kind === kind && o.projectId === f.scope.projects[index]);
    assert.ok(option);
    assert.equal(bulkKind(option), undefined);
    return { cursor, optionId: option.id, requestId: randomUUID() };
  }
  const run = (index: number, kind: ActionKind) => f.actions.execute(grant, select(index, kind));
  async function apply(index: number, kind: ActionKind) {
    const response = await run(index, kind);
    assert.equal(response.status, 'applied', kind + ': ' + response.reason);
    assert.equal(response.cursor, frame().cursor);
  }
  return { ...f, grant, frame, menu, task, review, select, apply, run, now: () => now, move(to: number) { now = to; } };
}

test('only an exact current article is available; no stale text, recommendations or images', async t => {
  const f = await bench(t);
  const s = f.frame();
  const active = await checkedArticles(s, f.menu());
  assert.equal(active.size, 2);
  assert.equal(active.get(f.task(18).id)?.article.after, '保存');
  assert.equal(active.get(f.task(7).id)?.article.after, '戻るる');
  assert.equal(f.review(7).verification, 'failed');
  assert.equal(f.review(2).brief?.status, 'not_generated');
  assert.equal(f.review(18).approval, 'pending');
  assert.doesNotMatch(JSON.stringify([s, f.menu()]), /data:image|\bpng\b|保存する操作なら/);
  assert.doesNotMatch(JSON.stringify(f.display.publicStatus()), /brief|approval|disposition/);
  assert.equal((await checkedArticles(s, f.menu({ ...f.grant, capabilities: ['pause'] }))).size, 0);
  for (const field of ['project', 'issue', 'title', 'policy', 'attempt', 'hash', 'expiry', 'url']) {
    const changed = structuredClone(s);
    const task = changed.tasks.find(t => t.projectId === f.scope.projects[18])!;
    const project = changed.projects.find(p => p.id === task.projectId)!;
    const r = changed.reviews.find(r => r.taskId === task.id)!;
    if (field === 'project') project.repositoryId = '808';
    if (field === 'issue') project.issues[0]!.number = 112;
    if (field === 'title') project.issues[0]!.title = '異なる作業';
    if (field === 'policy') project.policyRevision = 3;
    if (field === 'attempt') task.attempt!.id = randomUUID();
    if (field === 'hash') Object.assign(r.brief!, { contentHash: '0'.repeat(64) });
    if (field === 'expiry') Object.assign(r.brief!, { validUntil: s.observedAt });
    if (field === 'url') Object.assign(r.brief!, { url: 'invalid' });
    assert.throws(() => decodeSnapshot(changed), /invalid_runtime_status/);
  }
  f.move(f.review(18).independent!.validUntil);
  const expired = decodeSnapshot(f.frame(), s, f.now());
  assert.equal(f.review(18).brief?.status, 'stale');
  assert.equal((await checkedArticles(expired, f.menu())).size, 0);
  assert.throws(() => decodeSnapshot(s, expired, f.now()));
});

test('missing and unchecked explanations do not substitute for, nor revoke, an independent code review', async t => {
  const faults = { missingBrief: false, uncheckedBrief: true };
  const f = await bench(t, faults);
  assert.equal(f.review(18).brief?.status, 'unverified');
  faults.missingBrief = true;
  await f.apply(2, 'verify');
  assert.equal(f.review(2).brief?.status, 'not_generated');
  assert.equal((await checkedArticles(f.frame(), f.menu())).size, 0);
  assert.equal(f.review(18).approval, 'pending');
  await f.apply(18, 'approve'); // explicitly selected manual route with the original evidence
  assert.equal(f.review(18).approval, 'granted');
  assert.equal(f.review(18).brief?.status, 'unverified');
  assert.equal(f.metrics().drafts, 0);
});

test('opposite decisions race on one cursor; replay cannot release, approve, hand off or publish', async t => {
  const f = await bench(t);
  const before = f.metrics();
  const hold = f.select(18, 'hold_review');
  const change = f.select(18, 'request_changes');
  const approve = f.select(18, 'approve');
  const denied = await f.actions.execute({ ...f.grant, capabilities: ['approve'] }, hold);
  assert.equal(denied.reason, 'forbidden');
  const [ok, busy] = await Promise.all([hold, change].map(request => f.actions.execute(f.grant, request)));
  assert.equal(ok!.status, 'applied');
  assert.equal(busy!.reason, 'busy');
  assert.deepEqual(await f.actions.execute(f.grant, hold), ok);
  assert.equal((await f.actions.execute(f.grant, approve)).reason, 'stale');
  assert.equal((await f.actions.execute(f.grant, change)).reason, 'stale');
  assert.equal(f.review(18).disposition, 'held');
  assert.equal((await f.run(18, 'approve')).reason, 'decision_pending');
  assert.equal((await f.run(18, 'publish')).reason, 'decision_pending');
  await f.apply(18, 'release_review');
  await f.apply(18, 'request_changes');
  assert.equal(f.review(18).disposition, 'changes_requested');
  assert.equal((await f.run(18, 'approve')).reason, 'decision_pending');
  assert.deepEqual(f.metrics(), before);
  await f.apply(18, 'withdraw_changes');
  assert.equal(f.review(18).approval, 'pending');
  assert.equal(f.review(18).disposition, null);
  await f.apply(18, 'approve');
  await f.apply(18, 'publish');
  assert.equal(f.metrics().drafts, 1);
  assert.equal(f.metrics().spawns, before.spawns);
});

test('failure: requesting a correction is not spawning it; only explicit handoff creates another Attempt', async t => {
  const f = await bench(t);
  const first = f.task(7).attempt!.id;
  const spawns = f.metrics().spawns;
  await f.apply(7, 'hold_review');
  assert.equal((await f.run(7, 'handoff')).reason, 'decision_pending');
  await f.apply(7, 'release_review');
  await f.apply(7, 'request_changes');
  assert.equal(f.metrics().spawns, spawns);
  await f.apply(7, 'handoff');
  assert.notEqual(f.task(7).attempt?.id, first);
  assert.equal(f.metrics().spawns, spawns + 1);
  assert.ok(!f.review(7)?.disposition);
  assert.ok(!f.review(7)?.brief || f.review(7).brief?.status !== 'verified');
});

test('fresh SQLite reader sees only a committed human decision, including after a lost commit reply', async t => {
  let writer!: DatabaseSync, openReader!: () => DatabaseSync, policy!: Policy;
  const reader = SchedulerDatabase.prototype.reader;
  const watch = t.mock.method(SchedulerDatabase.prototype, 'reader', function(this: SchedulerDatabase, file: string) {
    writer = this.db; openReader = () => reader.call(this, file);
    return reader.call(this, file);
  });
  const fixture = Scheduler.controlFixture;
  const capture = t.mock.method(Scheduler, 'controlFixture', function(...args: Parameters<typeof fixture>) {
    policy = args[0];
    return fixture.apply(Scheduler, args);
  });
  const f = await bench(t);
  watch.mock.restore(); capture.mock.restore();
  const before = f.frame();
  function reopen() {
    const handle = openReader();
    try {
      return new RuntimeStatus(handle, before.generation, policy, { now: f.now }).read(f.scope);
    } finally { handle.close(); }
  }
  const original = DatabaseSync.prototype.exec;
  for (const after of [false, true]) {
    let cut = false;
    let during;
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
      if (!cut && this === writer && sql === 'COMMIT'
        && this.prepare("SELECT 1 FROM review_facts WHERE json_extract(payload,'$.disposition.state')='changes_requested'").get()) {
        cut = true;
        during = reopen();
        if (after) original.call(this, sql);
        throw Error('simulated loss');
      }
      return original.call(this, sql);
    });
    try { assert.equal((await f.run(18, 'request_changes')).reason, 'storage_unknown'); }
    finally { hook.mock.restore(); }
    assert.ok(cut);
    assert.deepEqual(during, before);
    assert.deepEqual(reopen(), f.frame());
    assert.equal(f.review(18).disposition, after ? 'changes_requested' : null);
  }
  assert.equal(f.metrics().drafts, 0);
});

test('operator role, HEAD and reviewer are checked again under the writer for requests and holds', async t => {
  const faults: DemoFaults = {};
  const f = await bench(t, faults);
  const original = DatabaseSync.prototype.exec;
  for (const reason of ['headChanged', 'missingReview', 'revoked'] as const) {
    const initial = f.frame();
    let live = true;
    const hook = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
      const result = original.call(this, sql);
      if (sql === 'BEGIN IMMEDIATE' && this.prepare('PRAGMA application_id').get()?.application_id === 41002) {
        if (reason === 'revoked') live = false;
        else faults[reason] = true;
      }
      return result;
    });
    try {
      const result = await f.actions.execute({ ...f.grant, authorized: () => live }, f.select(18, 'hold_review'));
      assert.equal(result.reason, reason === 'revoked' ? 'forbidden' : reason === 'headChanged' ? 'stale' : 'review_required');
      assert.deepEqual(f.frame(), initial);
    } finally {
      hook.mock.restore();
      faults.headChanged = faults.missingReview = false;
    }
  }
});
