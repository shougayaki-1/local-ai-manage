import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { isDeepStrictEqual as equal } from 'node:util';
import {
  canaryBrief, explain, narrativeView, resultId, type Author, type Confirmation, type Copy, type Editor,
  type NarrativeStore, type Plan, type Result, type Snapshot, type Source,
} from '../src/v2/review-narrative/index.ts';
import { briefStatus } from '../src/v2/runtime-status/synthetic-brief.ts';
import { syntheticRecord } from '../src/v2/runtime-status/synthetic-review.ts';
import { transaction } from '../src/v2/sqlite/database.ts';
import { sealed, verifyDiff, workspace } from './fixtures/control-projects.ts';
import { checkpoint, id, spec as original } from './fixtures/owned.ts';
import { syntheticSources } from './fixtures/scheduler.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// An actual new UTF-8 artifact outside the three GUI examples. Its verifier
// and its editor have distinct evidence; neither uses an author verdict.
function change(typo = false): Source {
  const before = 'なし', after = typo ? '検索結果なしし' : '検索結果なし';
  const body = 'diff --git a/empty.txt b/empty.txt\n--- a/empty.txt\n+++ b/empty.txt\n@@ -1 +1 @@\n-' + before + '\n+' + after + '\n';
  const base = hash(before + '\n'), head = hash(after + '\n'), digest = 'sha256:' + hash(body);
  const diff = { base, head, digest };
  const seal = { ...checkpoint, diff, artifactDigest: digest };
  const spec = { ...original, diff: { base, head: base, digest: 'sha256:' + base } };
  const passed = body.endsWith('\n+検索結果なし\n');
  const result: Result = { repositoryId: '412', generation: 2, spec, seal,
    artifact: { ...diff, body, checkpointId: seal.id },
    verification: { scope: seal.scope, diff, checkpointId: seal.id, verdict: passed ? 'passed' : 'failed',
      evidenceRef: 'private-check:' + hash(body) } };
  return { result, roles: { author: 'implementation-agent', editor: 'explanation-editor', revision: 3 },
    evidence: { forResult: resultId(result), reviewer: 'code-review', verdict: passed ? 'accepted' : 'rejected',
      observedAt: 100, validUntil: 180, purpose: '何が空なのかを伝える。', before, after,
      checked: passed ? '指定の文言に一致しました。' : '指定の文言と一致しません。',
      finding: passed ? '指摘なし。' : '末尾の一文字が重複。修正前です。',
      material: { kind: 'pair', before: hash('illustration A'), after: hash('illustration B') } } };
}

function proposal(plan: Plan) {
  const ok = plan.verification === 'passed';
  const copy: Copy = { subject: '検索結果が空のときの表示', reason: plan.purpose,
    effect: ok ? '何の結果かが分かります。' : '表記に誤りが残ります。',
    risk: '狭い画面では改行される可能性があります。', outstanding: '読み上げは未確認です。',
    decision: 'この表記でよいですか？', suggestion: ok ? 'approve' : 'revise',
    rationale: ok ? '対象が明記されています。' : '末尾の重複を取り除いてください。' };
  return { target: plan.target, references: plan.references, copy };
}

function fixture(t: TestContext, source = change()) {
  const directory = mkdtempSync(join(tmpdir(), 'review-narrative-'));
  const path = join(directory, 'isolated.sqlite');
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true }); });
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE result(payload TEXT) STRICT;
    CREATE TABLE witnesses(payload TEXT) STRICT;
    CREATE TABLE saved(payload TEXT) STRICT;`);
  db.prepare('INSERT INTO result VALUES(?)').run(JSON.stringify(source));
  const cuts = { before: false, after: false, omitWitness: false, now: 120 };
  const count = { author: 0, editor: 0 };
  const read = (table: 'result' | 'witnesses' | 'saved') => JSON.parse(
    String(db.prepare('SELECT payload FROM ' + table + ' ORDER BY rowid DESC LIMIT 1').get()?.payload ?? 'null'));
  const snapshot = (): Snapshot => ({
    now: cuts.now, source: read('result'), witness: read('witnesses'), saved: read('saved'),
  });
  const store: NarrativeStore = {
    read: () => transaction(db, snapshot, true),
    write(derive) {
      transaction(db, () => {
        const saved = derive(snapshot());
        db.prepare('INSERT INTO saved VALUES(?)').run(JSON.stringify(saved));
        if (cuts.before) throw Error('rollback');
      });
      if (cuts.after) throw Error('reply_lost');
    },
  };
  const author: Author = {
    identity: source.roles.author,
    async generate(plan) {
      count.author++;
      assert.doesNotMatch(JSON.stringify(plan), /private-check|synthetic-worktree|sessionNamespace|diff --git|quotaPoolIds/);
      return proposal(plan);
    },
  };
  const editor: Editor = {
    identity: source.roles.editor,
    async check(plan, draft) {
      count.editor++;
      const lines = source.result.artifact.body.split('\n');
      if (lines[4] !== '-' + plan.before || lines[5] !== '+' + plan.after
        || draft.copy.reason !== source.evidence.purpose || draft.copy.risk !== '狭い画面では改行される可能性があります。'
        || !equal(draft.copy, proposal(plan).copy)) return { verdict: 'inconsistent' };
      const reply = { verdict: 'consistent' as const, target: draft.target, contentHash: draft.contentHash };
      const record: Confirmation = { editor: this.identity, ...reply };
      if (!cuts.omitWitness) db.prepare('INSERT INTO witnesses VALUES(?)').run(JSON.stringify(record));
      return reply;
    },
  };
  return { source, store, author, editor, cuts, count,
    rows: () => db.prepare('SELECT COUNT(*) AS n FROM saved').get()!.n,
    reopen() { db.close(); db = new DatabaseSync(path); },
    change(next: Source | null) { db.prepare('INSERT INTO result VALUES(?)').run(JSON.stringify(next)); },
    run: () => explain(store, author, editor) };
}

test('non-catalog result → synthetic proposal → independent witness → atomic save → reopen; never a human grant', async t => {
  const f = fixture(t);
  assert.deepEqual(narrativeView(f.store.read()), { status: 'not_generated' });
  const view = await f.run();
  assert.equal(view.status, 'verified');
  assert.equal(view.copy.suggestion, 'approve');
  assert.equal(view.plan.before, 'なし');
  assert.equal(view.plan.after, '検索結果なし');
  assert.equal(view.plan.finding, '指摘なし。');
  assert.equal(view.plan.checked, '指定の文言に一致しました。');
  assert.doesNotMatch(JSON.stringify(f.store.read().saved), /granted|approval|private-check|synthetic-worktree/);
  f.reopen();
  assert.deepEqual(narrativeView(f.store.read()), view);
  assert.deepEqual(await f.run(), view);
  assert.deepEqual(f.count, { author: 1, editor: 1 });
  assert.equal(f.rows(), 1);
});

test('an accurate negative report is readable; neither failure nor rejection may recommend approval', async t => {
  const f = fixture(t, change(true));
  const lie: Author = { ...f.author, async generate(plan) {
    const p = proposal(plan);
    return { ...p, copy: { ...p.copy, suggestion: 'approve' } };
  } };
  await assert.rejects(explain(f.store, lie, f.editor), /invalid_narrative/);
  assert.equal(f.count.editor, 0);
  const view = await f.run();
  assert.equal(view.status, 'verified');
  assert.equal(view.plan.verification, 'failed');
  assert.equal(view.plan.review, 'rejected');
  assert.equal(view.copy.suggestion, 'revise');
});

test('agent cannot supply results/URLs, invent references, omit fields or rewrite an excerpt', async t => {
  const f = fixture(t);
  for (const patch of [
    { verification: 'passed' }, { verdict: 'consistent' }, { actor: 'other' }, { approval: true },
    { target: '0'.repeat(64) }, { checked: '試験はすべて成功しました。' }, { before: '修正前' },
    { material: 'https://invalid' }, { author: 'explanation-editor' },
  ]) await assert.rejects(explain(f.store, { ...f.author, async generate(p) {
    return { ...proposal(p), ...patch };
  } }, f.editor), /invalid_narrative/);
  for (const key of ['artifact', 'verification', 'review', 'material', 'extra']) {
    await assert.rejects(explain(f.store, { ...f.author, async generate(p) {
      p.references[key as 'artifact'] = '1'.repeat(64);
      return proposal(p);
    } }, f.editor), /invalid_narrative/);
  }
  for (const risk of ['', ' ', undefined, 'a'.repeat(321), 'https://example.invalid', '<html>', '\u202e反転']) {
    await assert.rejects(explain(f.store, { ...f.author, async generate(p) {
      return { ...proposal(p), copy: { ...proposal(p).copy, risk } };
    } }, f.editor), /invalid_narrative/);
  }
  assert.equal(f.count.editor, 0);
  assert.equal(f.rows(), 0);
});

test('a plausible false claim needs a real independent decision, not an author or agent self-attestation', async t => {
  const f = fixture(t);
  const lie: Author = { ...f.author, async generate(p) {
    return { ...proposal(p), copy: { ...proposal(p).copy, risk: '全端末で安全性を確認済み。' } };
  } };
  await assert.rejects(explain(f.store, lie, f.editor), /invalid_narrative/);
  for (const identity of [f.author.identity, f.source.evidence.reviewer, 'unknown']) {
    await assert.rejects(explain(f.store, f.author, { ...f.editor, identity }), /invalid_narrative/);
  }
  f.cuts.omitWitness = true;
  await assert.rejects(f.run(), /invalid_narrative/);
  f.cuts.omitWitness = false;
  for (const key of ['target', 'contentHash', 'verdict', 'editor']) {
    await assert.rejects(explain(f.store, f.author, { ...f.editor, async check(p, draft) {
      const response = await f.editor.check(p, draft);
      return { ...(response as object), [key]: 'wrong' };
    } }), /invalid_narrative/);
  }
  assert.equal(f.rows(), 0);
});

test('changed roles, policy, generation, task, scope, bytes, evidence or expiry cannot inherit any copy', async t => {
  const f = fixture(t);
  await f.run();
  const snapshot = f.store.read();
  const { result: r, evidence: e, roles } = f.source;
  const { spec, artifact, verification, seal } = r;
  const other = '1'.repeat(64);
  const changes: Result[] = [
    { ...r, repositoryId: '413' }, { ...r, generation: 3 },
    { ...r, spec: { ...spec, scope: { ...spec.scope, policyRevision: 8 } } },
    { ...r, spec: { ...spec, scope: { ...spec.scope, taskId: id<'task'>(101) } } },
    { ...r, spec: { ...spec, attemptId: id<'attempt'>(200) } },
    { ...r, spec: { ...spec, expiresAt: 250 } },
    { ...r, spec: { ...spec, worktree: { ...spec.worktree, identity: 'other' } } },
    { ...r, seal: { ...seal, revision: 2 } }, { ...r, seal: { ...seal, status: 'superseded' } },
    ...['base', 'head', 'digest', 'checkpointId', 'body'].map(k => ({ ...r, artifact: { ...artifact, [k]: other } })),
    { ...r, verification: { ...verification, verdict: 'failed' } },
    { ...r, verification: { ...verification, evidenceRef: 'new-proof' } },
  ];
  for (const result of changes) {
    const source = { ...f.source, result, evidence: { ...e, forResult: resultId(result) } };
    assert.deepEqual(narrativeView({ ...snapshot, source }), { status: 'stale' });
  }
  for (const edit of [
    { forResult: other }, { observedAt: 121 }, { validUntil: 120 }, { material: { ...e.material!, before: other } },
    { checked: '追加確認。' }, { finding: '報告なし。' }, { reviewer: roles.editor }, { purpose: '変更。' },
  ]) assert.deepEqual(narrativeView({ ...snapshot, source: { ...f.source, evidence: { ...e, ...edit } } }), { status: 'stale' });
  for (const edit of [{ revision: 4 }, { editor: roles.author }, { author: 'other' }]) {
    assert.deepEqual(narrativeView({ ...snapshot, source: { ...f.source, roles: { ...roles, ...edit } } }), { status: 'stale' });
  }
  assert.deepEqual(narrativeView({ ...snapshot, source: null }), { status: 'stale' });
  assert.deepEqual(narrativeView({ ...snapshot, now: e.validUntil }), { status: 'stale' });
  assert.deepEqual(narrativeView({ ...snapshot, witness: null }), { status: 'unverified' });
});

test('rewriting saved prose and refreshing all self-supplied hashes cannot recreate editorial evidence', async t => {
  const f = fixture(t);
  await f.run();
  const snapshot = f.store.read();
  const { draft, confirmation } = snapshot.saved!;
  const copy = { ...draft.copy, decision: '今すぐ承認しますか？' };
  const proposal = { target: draft.target, references: draft.references, copy };
  const contentHash = hash(JSON.stringify(['copy/v1', draft.author, proposal]));
  const saved = { draft: { ...draft, copy, contentHash }, confirmation: { ...confirmation, contentHash } };
  assert.deepEqual(narrativeView({ ...snapshot, saved }), { status: 'stale' });
  assert.deepEqual(narrativeView({ ...snapshot, saved: { ...saved, draft } }), { status: 'stale' });
});

test('drift at author, editor and final writer boundaries fails closed, even with a valid reply', async t => {
  const f = fixture(t);
  await assert.rejects(explain(f.store, { ...f.author, async generate(p) {
    f.change(null);
    return proposal(p);
  } }, f.editor), /invalid_narrative/);
  assert.equal(f.count.editor, 0);
  f.change(f.source);
  await assert.rejects(explain(f.store, f.author, { ...f.editor, async check(p, draft) {
    const answer = await f.editor.check(p, draft);
    f.change({ ...f.source, roles: { ...f.source.roles, revision: 4 } });
    return answer;
  } }), /invalid_narrative/);
  f.change(f.source);
  for (const now of [99, 180]) {
    await assert.rejects(explain({ ...f.store, write(derive) {
      f.cuts.now = now;
      f.store.write(derive);
    } }, f.author, f.editor), /invalid_narrative/);
    f.cuts.now = 120;
  }
  assert.equal(f.rows(), 0);
});

test('racing writers append one draft plus witness; replay does not append or re-infer', async t => {
  const f = fixture(t);
  const attempts = await Promise.allSettled([f.run(), f.run()]);
  assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(x => x.status === 'rejected').length, 1);
  const calls = { ...f.count };
  assert.equal((await f.run()).status, 'verified');
  assert.equal(f.rows(), 1);
  assert.deepEqual(f.count, calls);
});

test('rollback and lost COMMIT replies resolve only from a fresh committed read', async t => {
  const f = fixture(t);
  f.cuts.before = true;
  await assert.rejects(f.run(), /rollback/);
  f.reopen();
  assert.equal(f.rows(), 0);
  assert.equal(narrativeView(f.store.read()).status, 'not_generated');
  f.cuts.before = false;
  f.cuts.after = true;
  await assert.rejects(f.run(), /reply_lost/);
  f.reopen();
  const calls = { ...f.count };
  assert.equal((await f.run()).status, 'verified');
  assert.deepEqual(f.count, calls);
  assert.equal(f.rows(), 1);
});

test('catalog bridge retains exact title, typo and action proof; never extends them to new tasks', async () => {
  const source = await syntheticSources({ workbench: true }, Date.now, true);
  const projects = workspace(source);
  for (const i of [2, 7, 18]) {
    const row = source.entries[i]!;
    const spec = projects.seed(row).spec;
    const { seal, body } = sealed(row, i);
    const artifact = { ...seal.diff, body, checkpointId: seal.id };
    const verification = verifyDiff(seal, artifact);
    const subject = { repositoryId: row.repo, spec, seal, artifact, verification,
      independent: syntheticRecord(spec, seal, verification) };
    const now = Date.now();
    const saved = canaryBrief(subject, row.task.generation, now);
    assert.equal(briefStatus(subject, saved, now).status, 'verified');
    assert.throws(() => canaryBrief({ ...subject, repositoryId: '99999' }, 1, now));
    assert.throws(() => canaryBrief({ ...subject, artifact: { ...artifact, body: body + 'x' } }, 1, now));
    assert.throws(() => canaryBrief(subject, 2, now));
    assert.throws(() => canaryBrief(subject, 1, spec.expiresAt));
  }
});
