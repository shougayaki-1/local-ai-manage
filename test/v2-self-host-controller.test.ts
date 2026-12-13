import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { resultId, type Author, type Confirmation, type Editor } from '../src/v2/review-narrative/index.ts';
import { SelfHostController } from '../src/v2/self-host/controller.ts';
import { id } from './fixtures/owned.ts';
import { query } from './fixtures/scheduler.ts';
import { pilotFixture as setup } from './fixtures/self-host-pilot.ts';

const input = (c: SelfHostController) => {
  const {generation, revision} = c.view();
  return {generation, revision, requestId: randomUUID()};
};

test('Pilot: no cursor accepted without local allow, fresh scope and a positive absolute quota observation', async t => {
  const f = await setup(t);
  assert.equal(f.controller.view().phase, 'locked');
  await assert.rejects(f.controller.request(input(f.controller), () => true));
  await f.controller.enable();
  assert.equal(f.controller.view().reason, 'observation_unknown');
  f.unknown();
  await f.controller.observeCapacity();
  assert.equal(f.controller.view().requestAvailable, false);
  await assert.rejects(f.controller.request(input(f.controller), () => true));
  assert.equal(f.controls.spawn, 0);
});

test('Pilot: stale browser cursor, revoked permit and scope drift do not consume the one request', async t => {
  const f = await setup(t);
  const stale = input(f.controller);
  await f.controller.enable();
  await f.controller.observeCapacity();
  assert.equal(f.controller.view().phase, 'ready');
  await assert.rejects(f.controller.request(stale, () => true));
  await assert.rejects(f.controller.request(input(f.controller), () => false));
  f.allowed.delete('execute');
  await assert.rejects(f.controller.request(input(f.controller), () => true));
  f.allowed.add('execute');
  f.changeScope();
  assert.equal(f.controller.view().reason, 'observation_unknown');
  await assert.rejects(f.controller.request(input(f.controller), () => true));
  assert.equal(f.controls.spawn, 0);
});

test('Pilot: two requests race; one launch, no rerun on response loss or trusted isolated reopen', async t => {
  const f = await setup(t);
  await f.controller.enable();
  await f.controller.observeCapacity();
  const a = input(f.controller), b = input(f.controller);
  const p = f.controller.request(a, () => true);
  await assert.rejects(f.controller.request(b, () => true));
  await p;
  await f.source.waitForLaunch(f.spec.attemptId).promise;
  for (let i = 0; i < 50 && f.controller.view().task?.status !== 'running'; ++i) {
    await new Promise<void>(ok => setImmediate(ok));
  }
  assert.equal(f.controller.view().task?.status, 'running');

  f.source.finish(f.spec, {kind: 'interrupted'});
  for (let i = 0; i < 50 && f.controller.view().phase !== 'finished'; ++i) {
    await new Promise<void>(ok => setImmediate(ok));
  }
  assert.equal(f.controller.view().phase, 'finished');
  const position = f.controller.position();
  await f.controller.close();
  const c = new SelfHostController(f.connection, position);
  try {
    assert.equal(c.view().phase, 'finished');
    await assert.rejects(c.request(input(c), () => true));
    assert.equal(f.controls.spawn, 1);
    assert.deepEqual(query(f.path, 'SELECT active FROM dispatches'), [{active:0}]);
  } finally { await c.close(); }
});

test('Pilot: candidate requires durable independent termination and same separately committed bytes', async t => {
  const f = await setup(t);
  await f.controller.enable();
  await f.controller.observeCapacity();
  await f.controller.request(input(f.controller), () => true);
  await f.source.waitForLaunch(f.spec.attemptId).promise;
  for (let i = 0; i < 50 && f.controller.view().task?.status !== 'running'; ++i) {
    await new Promise<void>(ok => setImmediate(ok));
  }
  assert.equal(f.controller.view().task?.status, 'running');

  const checkpointId = id<'checkpoint'>(415);
  f.candidate();
  f.controls.proof = false;
  f.source.finish(f.spec, {kind: 'candidate', checkpointId});
  await assert.rejects(f.controller.seal(f.work.site, f.work.site.base));
  f.controls.proof = true;
  let observed = false;
  for (let i = 0; i < 50 && !observed; ++i) {
    await f.controller.observeExit();
    observed = query(f.path, "SELECT substr(state,1,8192) AS payload FROM launches")
      .some(record => String(record.payload).includes('exit_confirmed'));
    if (!observed) await new Promise<void>(ok => setImmediate(ok));
  }
  assert.ok(observed);
  await assert.rejects(f.controller.seal(f.work.site, f.work.site.base));
  const head = f.work.commit();
  const result = await f.controller.seal(f.work.site, head);
  assert.equal(result.checkpoint.id, checkpointId);
  assert.equal(result.artifact.head, head);
  assert.equal(result.artifact.digest, result.checkpoint.artifactDigest);
  assert.equal(f.controller.view().task?.checkpoint, checkpointId);
  assert.equal(f.controller.view().phase, 'review_required');
  assert.equal(f.controls.spawn, 1);

  const verification = {scope: result.checkpoint.scope, diff: result.checkpoint.diff,
    checkpointId, verdict: 'passed' as const, evidenceRef: 'offline-bounded-check'};
  let witness: Confirmation | null = null, issueWitness = false, authors = 0, editors = 0;
  const evidence: import('../src/v2/self-host/narrative.ts').PilotNarrativeEvidence = {
    source(stored) {
      if (stored.artifact.head !== head || stored.artifact.digest !== result.artifact.digest
        || stored.verification.evidenceRef !== verification.evidenceRef) return null;
      return {result: stored, roles: {author: 'fixture-author', editor: 'fixture-editor', revision: 1},
        evidence: {forResult:resultId(stored), reviewer:'fixture-reviewer', verdict:'accepted',
          observedAt: 99, validUntil: 149, purpose: '実行状態の区別を伝えます。', before: '用語集なし',
          after: '照合待ちの説明を追加。', checked: '指定の文書だけが追加されています。', finding: '差分を確認しました。', material: null}};
    },
    witness: () => witness,
  };
  const author: Author = {identity: 'fixture-author', async generate(plan) {
    authors++;
    return {target: plan.target, references: plan.references, copy: {subject: '実行状態の用語集',
      reason: plan.purpose, effect: '照合待ちを確認できます。', risk: '実機は未確認です。', outstanding: '実行は確認していません。',
      decision: '人が文書をご確認ください。', suggestion: 'hold', rationale: '実機の試験とは異なります。'}};
  }};
  const editor: Editor = {identity: 'fixture-editor', async check(plan, draft) {
    editors++;
    assert.equal(plan.after, '照合待ちの説明を追加。');
    const reply = {target: draft.target, contentHash: draft.contentHash, verdict: 'consistent' as const};
    if (issueWitness) witness = {...reply, editor: this.identity};
    return reply;
  }};
  await assert.rejects(f.controller.explain(f.work.site, head, verification, evidence, author, editor));
  assert.equal(authors, 0);
  f.allowed.add('explain');
  await assert.rejects(f.controller.explain(f.work.site, head, verification, evidence, author, editor));
  assert.equal((await f.controller.explanation(f.work.site, head, verification, evidence)).status, 'not_generated');
  issueWitness = true;
  const accepted = await f.controller.explain(f.work.site, head, verification, evidence, author, editor);
  assert.equal(accepted.status, 'verified');
  assert.equal(authors, 2);
  assert.equal(editors, 2);
  const position = f.controller.position();
  await f.controller.close();
  const reopened = new SelfHostController(f.connection, position);
  try {
    assert.deepEqual(await reopened.explanation(f.work.site, head, verification, evidence), accepted);
    assert.equal((await reopened.explanation(f.work.site, head, {...verification, evidenceRef: 'other-run'}, evidence)).status, 'stale');
    assert.equal((await reopened.explanation(f.work.site, 'a'.repeat(40), verification, evidence)).status, 'stale');
    assert.equal(reopened.view().phase, 'review_required'); // an advisory verdict is never authorization
  } finally { await reopened.close(); }
});

test('Pilot: caller cannot replace the installed Issue or fixed ticket by retaining its former plan key', async t => {
  const f = await setup(t);
  await f.controller.enable();
  await f.controller.observeCapacity();
  const before = f.controller.view();
  const changed = Object.assign(structuredClone(f.connection.pinned.plan), {issueNumber: before.issueNumber + 1});
  Object.assign(f.connection, {pinned: {...f.connection.pinned, plan: changed},
    scopeEvidence: () => ({...changed, issueNumber: changed.issueNumber})});
  assert.equal(f.controller.view().issueNumber, before.issueNumber);
  assert.equal(f.controller.view().revision, before.revision);
  // The original grant is still about the original Issue, never the replacement.
  assert.notEqual(f.controller.view().issueNumber, changed.issueNumber);
});
