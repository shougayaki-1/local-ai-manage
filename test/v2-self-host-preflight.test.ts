import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

const productLauncher = fileURLToPath(new URL('../scripts/v2-pilot-preflight.mjs', import.meta.url));
const repo = dirname(dirname(productLauncher));
const productHead = '554ed33058dd7a96898e77c086988cbf362c513e';
const productTree = 'b0a1e86ef90a00bc4024815de90adfb6b06dfc3f';
const origin = 'https://github.com/shougayaki-1/local-ai-manage.git';
const branch = 'develop/v2';
const git = '/usr/bin/git';
const blocked = [
  'realExecutionWorktree', 'liveWorkerIsolation', 'v1Exclusion', 'providerSpendControl',
  'includedCapacity', 'liveExecutionEntry', 'independentExitAndEffects', 'operatorApproval',
];

let temp: string;
let launcher: string;
let sha: string;
let root: string;
let clone: string;
let base: Buffer;
function localGit(cwd: string, args: string[]) {
  return execFileSync(git, args, {
    cwd, encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOME: '/nonexistent', PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file',
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'noreply@example.invalid',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' },
  }).trimEnd();
}
function fixture(parent: string, id: string) {
  const pilot = join(parent, 'self-host-pilot');
  const worker = join(pilot, 'worker');
  const checkout = join(worker, 'clone-' + id.slice(0, 8));
  mkdirSync(pilot, { mode: 0o700 });
  mkdirSync(worker, { mode: 0o700 });
  mkdirSync(checkout, { mode: 0o700 });
  return { worker, checkout };
}

before(() => {
  temp = mkdtempSync(join(realpathSync(tmpdir()), 'lam61-preflight-'));
  const source = join(temp, 'fixture-source');
  mkdirSync(join(source, 'docs/v2'), { recursive: true });
  writeFileSync(join(source, 'README.md'), 'Test only.\n');
  writeFileSync(join(source, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(source, 'docs/v2/test.md'), 'Some sample content\n');
  // These names distinguish Git's directory ordering from simple JS sorting.
  writeFileSync(join(source, 'docs.txt'), 'Test only.\n');
  writeFileSync(join(source, 'docs-archive.txt'), 'Test only.\n');
  writeFileSync(join(source, 'executable.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  localGit(source, ['init', '-q']);
  localGit(source, ['add', '.']);
  localGit(source, ['-c', 'commit.gpgSign=false', 'commit', '-qm', 'Exact synthetic fixture']);
  sha = localGit(source, ['rev-parse', 'HEAD']);
  const tree = localGit(source, ['rev-parse', 'HEAD^{tree}']);
  const { worker, checkout } = fixture(temp, sha);
  root = worker;
  clone = checkout;
  localGit(clone, ['init', '-q']);
  localGit(clone, ['fetch', '-q', '--no-tags', source, sha]);
  localGit(clone, ['remote', 'add', 'origin', origin]);
  localGit(clone, ['update-ref', 'refs/remotes/origin/' + branch, sha]);
  localGit(clone, ['checkout', '-q', '-b', branch, sha]);
  base = readFileSync(join(clone, '.git/config'));
  // Use the entire CLI, changing only its pinned content IDs in this isolated
  // copy: CI's shallow PR checkout need not contain today's production commit.
  const script = readFileSync(productLauncher, 'utf8');
  assert(script.includes(productHead) && script.includes(productTree));
  launcher = join(temp, 'synthetic-preflight.mjs');
  writeFileSync(launcher, script.replace(productHead, sha).replace(productTree, tree));
});
after(() => { if (temp) rmSync(temp, { recursive: true, force: true }); });

function invoke(arg = root, env?: Record<string, string>) {
  const result = spawnSync(process.execPath, [launcher, '--worker-root', arg], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.launch, 'NO-GO');
  assert.equal(report.issue, 61);
  assert.equal(report.expectedHead, sha);
  assert(!result.stdout.includes(temp));
  assert(!result.stdout.includes('PRIVATE_DO_NOT_PRINT'));
  for (const key of blocked) assert.equal(report.checks[key], 'UNKNOWN');
  return { status: result.status, checks: report.checks };
}

function expectCheck(key: string) {
  const result = invoke();
  assert.equal(result.status, 2);
  assert.equal(result.checks[key], 'UNVERIFIED');
}

// Include index and metadata in the fixture's version without reading anything
// beyond the disposable repository created above; atime is not an invariant.
function snapshot(dir: string) {
  const state = createHash('sha256');
  function visit(path: string) {
    const st = lstatSync(path, { bigint: true });
    state.update(JSON.stringify([path, String(st.ino), String(st.mode), String(st.ctimeNs), String(st.mtimeNs)]));
    if (st.isSymbolicLink()) state.update(readlinkSync(path));
    else if (st.isFile()) state.update(readFileSync(path));
    else if (st.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
  }
  visit(dir);
  return state.digest('hex');
}

test('exact product tree is attested without mutation, with every execution gate still unknown', () => {
  const before = snapshot(root);
  const result = invoke();
  assert.equal(result.status, 3);
  for (const key of ['workerRoot', 'checkoutPins', 'glossaryAbsent', 'cleanCheckout']) {
    assert.equal(result.checks[key], 'PASS');
  }
  assert.equal(snapshot(root), before);
});

test('unmodified operator entry point matches the fixed product when its source object is available', t => {
  try { localGit(repo, ['cat-file', '-e', productHead + '^{commit}']); }
  catch { return t.skip('Fixed production commit not present in shallow source checkout'); }
  const parent = join(temp, 'actual-product');
  mkdirSync(parent, { mode: 0o700 });
  const { worker, checkout } = fixture(parent, productHead);
  localGit(checkout, ['init', '-q']);
  localGit(checkout, ['fetch', '-q', '--no-tags', repo, productHead]);
  localGit(checkout, ['remote', 'add', 'origin', origin]);
  localGit(checkout, ['update-ref', 'refs/remotes/origin/' + branch, productHead]);
  localGit(checkout, ['checkout', '-q', '--detach', productHead]);
  const before = snapshot(worker);
  const result = spawnSync(process.execPath, [productLauncher, '--worker-root', worker], { encoding: 'utf8' });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 3);
  const report = JSON.parse(result.stdout);
  assert.equal(report.expectedHead, productHead);
  assert.equal(report.expectedTree, productTree);
  assert.equal(report.checks.cleanCheckout, 'PASS');
  assert.equal(report.launch, 'NO-GO');
  assert.equal(snapshot(worker), before);
});

test('repo-local include/fsmonitor/hook settings are refused, ambient Git variables do not control reads', () => {
  const cfg = join(clone, '.git/config');
  const bad = join(temp, 'PRIVATE_DO_NOT_PRINT.gitconfig');
  const marker = join(temp, 'invoked');
  const monitor = join(temp, 'monitor');
  writeFileSync(monitor, '#!/bin/sh\nprintf bad > "' + marker + '"\n', { mode: 0o700 });
  writeFileSync(bad, '[core]\n  fsmonitor = ' + monitor + '\n');
  try {
    writeFileSync(cfg, Buffer.concat([base, Buffer.from('\n[include]\n  path = ' + bad + '\n')]));
    expectCheck('checkoutPins');
    writeFileSync(cfg, Buffer.concat([base, Buffer.from('\n[core]\n  fsmonitor = ' + monitor + '\n')]));
    expectCheck('checkoutPins');
  } finally {
    writeFileSync(cfg, base);
  }
  assert.equal(invoke(root, { ...process.env, GIT_DIR: bad, GIT_WORK_TREE: '/', GIT_INDEX_FILE: bad,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: monitor,
    GIT_CONFIG_GLOBAL: bad, GIT_ALLOW_PROTOCOL: 'https', HOME: temp }).status, 3);
  assert(!existsSync(marker));
});

test('a symbolic root or non-private route cannot qualify', () => {
  const other = join(temp, 'other', 'self-host-pilot');
  mkdirSync(other, { recursive: true, mode: 0o700 });
  symlinkSync(root, join(other, 'worker'), 'dir');
  assert.equal(invoke(join(other, 'worker')).checks.workerRoot, 'UNVERIFIED');
  try { chmodSync(root, 0o750); expectCheck('workerRoot'); }
  finally { chmodSync(root, 0o700); }
});

test('a symlinked clone or linked Git object directory cannot qualify', () => {
  const original = join(root, 'original');
  renameSync(clone, original);
  symlinkSync(original, clone, 'dir');
  try { expectCheck('checkoutPins'); }
  finally { rmSync(clone); renameSync(original, clone); }

  const objects = join(clone, '.git/objects');
  const outside = join(temp, 'fixture-objects');
  renameSync(objects, outside);
  symlinkSync(outside, objects, 'dir');
  try { expectCheck('checkoutPins'); }
  finally { rmSync(objects); renameSync(outside, objects); }
});

test('different HEAD or stale origin ref cannot qualify even if checkout file bytes match', () => {
  const different = localGit(clone, ['commit-tree', 'HEAD^{tree}', '-m', 'different']);
  try {
    localGit(clone, ['update-ref', 'refs/heads/' + branch, different]);
    expectCheck('checkoutPins');
    localGit(clone, ['update-ref', 'refs/heads/' + branch, sha]);
    localGit(clone, ['update-ref', 'refs/remotes/origin/' + branch, different]);
    expectCheck('checkoutPins');
  } finally {
    localGit(clone, ['update-ref', 'refs/heads/' + branch, sha]);
    localGit(clone, ['update-ref', 'refs/remotes/origin/' + branch, sha]);
  }
});

test('an untracked or case-folded glossary target is rejected without showing file content', () => {
  for (const name of ['self-host-runtime-glossary.md', 'Self-Host-Runtime-Glossary.MD']) {
    const path = join(clone, 'docs/v2', name);
    writeFileSync(path, 'PRIVATE_DO_NOT_PRINT');
    try { expectCheck('glossaryAbsent'); } finally { rmSync(path); }
  }
  const outside = join(temp, 'outside-secret-canary');
  writeFileSync(outside, 'PRIVATE_DO_NOT_PRINT');
  const target = join(clone, 'docs/v2/self-host-runtime-glossary.md');
  symlinkSync(outside, target);
  try { expectCheck('glossaryAbsent'); } finally { rmSync(target); }
});

test('tracked bytes and staged/index exception state are verified, not checked by mtime', () => {
  const readme = join(clone, 'README.md');
  const original = readFileSync(readme);
  const modified = Buffer.from(original);
  modified.writeUInt8(original.readUInt8(0) ^ 1, 0);
  try {
    writeFileSync(readme, modified);
    expectCheck('cleanCheckout');
  } finally { writeFileSync(readme, original); }
  for (const [set, reset] of [['--skip-worktree', '--no-skip-worktree'],
    ['--assume-unchanged', '--no-assume-unchanged']] as const) {
    try { localGit(clone, ['update-index', set, 'README.md']); expectCheck('cleanCheckout'); }
    finally { localGit(clone, ['update-index', reset, 'README.md']); }
  }
  try {
    writeFileSync(readme, modified);
    localGit(clone, ['add', 'README.md']);
    writeFileSync(readme, original);
    expectCheck('cleanCheckout');
  } finally { localGit(clone, ['reset', '-q', sha, '--', 'README.md']); }
});

test('ignored directories, linked tracked files, and special tracked permissions are refused', () => {
  const ignored = join(clone, 'node_modules');
  mkdirSync(ignored);
  try { expectCheck('cleanCheckout'); } finally { rmSync(ignored, { recursive: true }); }

  const path = join(clone, 'README.md');
  const copy = join(temp, 'same-contents');
  copyFileSync(path, copy);
  rmSync(path);
  symlinkSync(copy, path);
  try { expectCheck('cleanCheckout'); } finally { rmSync(path); copyFileSync(copy, path); }

  try { chmodSync(path, 0o4644); expectCheck('cleanCheckout'); } finally { chmodSync(path, 0o644); }
});

test('unknown CLI arguments cannot become an execution path', () => {
  const r = spawnSync(process.execPath, [launcher, '--execute', root], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).launch, 'NO-GO');
  assert.equal(r.stderr, '');
});
