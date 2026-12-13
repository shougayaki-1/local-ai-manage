import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { glossaryLimit, glossaryPatch, glossaryPath, inspectGlossary } from '../src/v2/self-host/worker-checkout.ts';
import { workerSite } from './fixtures/worker-site.ts';

test('Glossary: deterministic UTF-8 patch and raw bytes use distinct fingerprints; plain bounded LF only', () => {
  const text = '# 進行状況\n\n- 待機中\n';
  const patch = glossaryPatch(text);
  const hash = (value: string) => 'sha256:' + createHash('sha256').update(value).digest('hex');
  assert.equal(patch.body, 'diff --git a/' + glossaryPath + ' b/' + glossaryPath + '\nnew file mode 100644\n'
    + '--- /dev/null\n+++ b/' + glossaryPath + '\n@@ -0,0 +1,3 @@\n+# 進行状況\n+\n+- 待機中\n');
  assert.equal(patch.contentDigest, hash(text));
  assert.equal(patch.artifactDigest, hash(patch.body));
  assert.notEqual(patch.contentDigest, patch.artifactDigest);
  for (const invalid of ['\n', 'a', 'a\r\n', 'a\0\n', 'a\u202e\n', '\ufefftext\n', '\ud800\n',
    '雪'.repeat(Math.ceil(glossaryLimit / 3)) + '\n']) assert.throws(() => glossaryPatch(invalid));
  assert.ok(glossaryPatch('a'.repeat(glossaryLimit - 1) + '\n'));
});

test('Glossary: untracked output is NOT a commit. Only the exact authorized one-parent commit retains both byte proofs', t => {
  const { site, write, git, content, commit } = workerSite(t);
  const clean = inspectGlossary(site, 'clean');
  assert.equal(clean.diff.head, site.base);
  assert.throws(() => inspectGlossary(site, 'candidate'));
  write();
  assert.throws(() => inspectGlossary(site, 'clean'));
  const candidate = inspectGlossary(site, 'candidate');
  assert.equal(candidate.baselineDigest, clean.baselineDigest);
  assert.equal(candidate.diff.base, site.base);
  assert.equal(candidate.diff.head, site.base);
  assert.equal(candidate.body, glossaryPatch(content).body);
  assert.equal(candidate.diff.digest, candidate.artifactDigest);
  assert.ok(Object.isFrozen(candidate) && Object.isFrozen(candidate.diff));
  assert.equal(git('status', '--porcelain'), '?? ' + glossaryPath);
  assert.throws(() => inspectGlossary(site, 'committed', { head: site.base, candidate }));
  const head = commit();
  assert.throws(() => inspectGlossary(site, 'candidate'));
  const after = inspectGlossary(site, 'committed', { head, candidate });
  assert.equal(after.diff.head, head);
  assert.equal(after.diff.digest, candidate.artifactDigest);
  assert.equal(after.contentDigest, candidate.contentDigest);
  assert.equal(git('status', '--porcelain'), '');
  for (const mismatch of [{ body: 'text' }, { repositoryId: '902' }, { baselineDigest: 'new' }]) {
    assert.throws(() => inspectGlossary(site, 'committed', { head, candidate: { ...candidate, ...mismatch } }));
  }
  assert.throws(() => inspectGlossary(site, 'committed', { head: 'a'.repeat(40), candidate }));
});

test('Glossary: extra files including ignored, links, directories, modifications and index masking never pass', t => {
  const { site, target, write, git, content, tracked, tree } = workerSite(t);
  const reject = () => assert.throws(() => inspectGlossary(site, 'candidate'), /^Error: glossary_unverified$/);
  write();
  for (const name of ['additional.md', 'blocked.ignored', 'dir']) {
    const path = join(tree, name);
    if (name === 'dir') mkdirSync(path);
    else writeFileSync(path, 'unexpected');
    reject();
    rmSync(path, { recursive: true });
  }
  chmodSync(target, 0o755);
  reject();
  write(Buffer.from([0xff, 0x0a]));
  reject();
  rmSync(target);
  symlinkSync(tracked, target);
  reject();
  rmSync(target);
  linkSync(tracked, target);
  reject();
  rmSync(target);
  write(content);
  git('update-index', '--assume-unchanged', 'docs/v2/readme.md');
  reject();
  writeFileSync(tracked, 'modified\n');
  reject();
  git('update-index', '--no-assume-unchanged', 'docs/v2/readme.md');
  reject();
  writeFileSync(tracked, 'original\n');
  git('add', glossaryPath);
  reject();
});

test('Glossary: refuse re-bound roots, attached branches, upstream drift or different remote identity', t => {
  const { site, root, tree, git } = workerSite(t);
  const alias = join(root, 'alias');
  symlinkSync(tree, alias);
  for (const patch of [{ root: tree }, { tree: alias }, { base: '0'.repeat(40) },
    { repository: { ...site.repository, fullName: 'other/repo' } }]) {
    assert.throws(() => inspectGlossary({ ...site, ...patch }, 'clean'));
  }
  chmodSync(root, 0o755);
  assert.throws(() => inspectGlossary(site, 'clean'));
  chmodSync(root, 0o700);
  git('switch', '-qc', 'not-detached');
  assert.throws(() => inspectGlossary(site, 'clean'));
  git('switch', '--detach');
  git('remote', 'set-url', '--push', 'origin', 'https://example.invalid/new.git');
  assert.throws(() => inspectGlossary(site, 'clean'));
  renameSync(tree, join(root, 'replaced'));
  assert.throws(() => inspectGlossary(site, 'clean'));
});

test('Glossary: committed replacement, extra tracked change or intervening commit is not the candidate', t => {
  for (const change of ['other-body', 'also-tracked', 'extra-commit']) {
    const { site, write, git, tracked, commit } = workerSite(t);
    write();
    const candidate = inspectGlossary(site, 'candidate');
    if (change === 'other-body') write('# 別案\n');
    if (change === 'also-tracked') { writeFileSync(tracked, 'changed\n'); git('add', '.'); }
    if (change === 'extra-commit') git('commit', '--allow-empty', '-qm', 'unexpected');
    const head = commit();
    assert.throws(() => inspectGlossary(site, 'committed', { head, candidate }));
  }
});
