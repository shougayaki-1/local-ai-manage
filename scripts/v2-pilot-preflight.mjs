// Standalone, offline inspection of the prepared #61 clone, not a launcher.
// Keep this script outside that clone. No code from the inspected checkout is run.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';

const head = '554ed33058dd7a96898e77c086988cbf362c513e';
const tree = 'b0a1e86ef90a00bc4024815de90adfb6b06dfc3f';
const branch = 'develop/v2';
const origin = 'https://github.com/shougayaki-1/local-ai-manage.git';
const target = 'docs/v2/self-host-runtime-glossary.md';
const git = '/usr/bin/git';
const MiB = 1024 * 1024;

function expect(ok) {
  if (!ok) throw Error('unverified');
}

function canonical(path) {
  expect(realpathSync(path) === path);
  const st = lstatSync(path, { bigint: true });
  expect(st.uid === BigInt(process.getuid()) && (st.mode & 0o7022n) === 0n);
  return st;
}

function directory(path) {
  const st = canonical(path);
  expect(st.isDirectory());
  return st;
}

function regular(path, max) {
  const st = canonical(path);
  expect(st.isFile() && st.nlink === 1n && st.size <= BigInt(max));
  return st;
}

function read(path, max) {
  const st = regular(path, max);
  const same = s => s.ino === st.ino && s.dev === st.dev && s.ctimeNs === st.ctimeNs && s.size === st.size;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    expect(same(fstatSync(fd, { bigint: true })));
    const out = Buffer.alloc(Number(st.size));
    for (let n = 0; n < out.length;) {
      const size = readSync(fd, out, n, out.length - n, null);
      expect(size > 0);
      n += size;
    }
    expect(same(fstatSync(fd, { bigint: true })) && same(lstatSync(path, { bigint: true })));
    return { out, mode: st.mode };
  } finally {
    closeSync(fd);
  }
}

function utf8(out) {
  const text = out.toString('utf8');
  expect(out.equals(Buffer.from(text)));
  return text;
}

function entries(path) {
  const out = readdirSync(path, { encoding: 'buffer' }).map(utf8);
  expect(out.length <= 8192);
  return out;
}

function gitRead(cwd, ...args) {
  const out = execFileSync(git, [
    '--no-pager', '--no-optional-locks',
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args,
  ], {
    cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 2 * MiB,
    env: {
      HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent', LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_OPTIONAL_LOCKS: '0',
    },
  });
  return utf8(out);
}

function absent(path) {
  try { lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
  return false;
}

function checkGitMetadata(clone) {
  const st = lstatSync(git);
  expect(realpathSync(git) === git && st.isFile() && (st.mode & 0o6022) === 0 && (st.mode & 0o111) !== 0
    && (process.platform !== 'darwin' || st.uid === 0));
  const db = join(clone, '.git');
  directory(db);
  for (const name of [
    'commondir', 'config.worktree', 'index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD',
    'REVERT_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG',
    'info/grafts', 'objects/info/alternates', 'objects/info/http-alternates',
  ]) expect(absent(join(db, name)));
  for (const name of entries(db)) expect(!/^(sharedindex\.|\.git$)/.test(name));
  const config = join(db, 'config');
  const configBytes = read(config, 16 * 1024).out;
  // --file + --no-includes from outside the clone. Do not load an unvetted local config.
  const settings = gitRead('/', 'config', '--file', config, '--no-includes', '--null', '--list').split('\0');
  expect(settings.pop() === '' && read(config, 16 * 1024).out.equals(configBytes));
  const values = new Map([
    ['core.repositoryformatversion', ['0']], ['core.filemode', ['true']],
    ['core.bare', ['false']], ['core.logallrefupdates', ['true', 'false']],
    ['core.ignorecase', ['true', 'false']], ['core.precomposeunicode', ['true', 'false']],
    ['remote.origin.url', [origin]], ['remote.origin.tagopt', ['--no-tags']],
    ['remote.origin.fetch', ['+refs/heads/*:refs/remotes/origin/*',
      '+refs/heads/' + branch + ':refs/remotes/origin/' + branch]],
    ['branch.' + branch + '.remote', ['origin']], ['branch.' + branch + '.merge', ['refs/heads/' + branch]],
  ]);
  const seen = new Set();
  for (const record of settings) {
    const i = record.indexOf('\n');
    const key = record.slice(0, i);
    expect(i > 0 && !seen.has(key) && values.get(key)?.includes(record.slice(i + 1)));
    seen.add(key);
  }
  expect(seen.has('remote.origin.url') && seen.has('remote.origin.fetch'));
  const rawHead = utf8(read(join(db, 'HEAD'), 128).out);
  expect(rawHead === head + '\n' || rawHead === 'ref: refs/heads/' + branch + '\n');
  for (const file of ['index', 'packed-refs', 'shallow']) {
    const path = join(db, file);
    if (file === 'index' || !absent(path)) regular(path, 4 * MiB);
  }
  // Prevent Git following externally located storage, ref symlinks or promisor packs.
  const inside = (dir, accept, depth = 0) => {
    directory(dir);
    expect(depth <= 10);
    for (const base of entries(dir)) {
      expect(accept(base, depth));
      const path = join(dir, base);
      const st = canonical(path);
      if (st.isDirectory()) inside(path, accept, depth + 1);
      else regular(path, 256 * MiB);
    }
  };
  inside(join(db, 'refs'), n => /^[a-zA-Z0-9._-]+$/.test(n) && !n.endsWith('.lock'));
  const objects = join(db, 'objects');
  directory(objects);
  for (const n of entries(objects)) {
    const dir = join(objects, n);
    if (n === 'pack') inside(dir, (name, level) => level === 0 && /^pack-[0-9a-f]{40}\.(pack|idx|rev|bitmap)$/.test(name));
    else if (n === 'info') {
      directory(dir);
      expect(entries(dir).length === 0);
    } else {
      expect(/^[0-9a-f]{2}$/.test(n));
      inside(dir, (name, level) => level === 0 && /^[0-9a-f]{38}$/.test(name));
    }
  }
  // .git/info may contain an optional local ignore file; it has no effect on
  // the raw file scan. Reject a redirected info directory before Git reads it.
  const info = join(db, 'info');
  if (!absent(info)) {
    directory(info);
    for (const n of entries(info)) {
      expect(n === 'exclude');
      regular(join(info, n), 16 * 1024);
    }
  }
  return configBytes;
}

const objectId = (kind, bytes) => createHash('sha1')
  .update(kind + ' ' + bytes.length + '\0').update(bytes).digest('hex');

// Reconstruct the pinned tree from file names, modes and blob ids. Merely
// relying on the id in a local commit does not validate the parsed tree bytes.
function checkTree(files, dirs) {
  const grouped = new Map(['.', ...dirs].map(path => [path, []]));
  for (const [path, { mode, oid }] of files) {
    grouped.get(dirname(path)).push({ name: basename(path), mode, oid, directory: false });
  }
  for (const path of dirs) {
    grouped.get(dirname(path)).push({ name: basename(path), mode: '40000', directory: true, path });
  }
  const digest = path => objectId('tree', Buffer.concat(grouped.get(path)
    .sort((a, b) => Buffer.compare(Buffer.from(a.name + (a.directory ? '/' : '')),
      Buffer.from(b.name + (b.directory ? '/' : ''))))
    .flatMap(e => [Buffer.from(e.mode + ' ' + e.name + '\0'),
      Buffer.from(e.directory ? digest(e.path) : e.oid, 'hex')])));
  expect(digest('.') === tree);
}

function checkPins(clone) {
  const configBytes = checkGitMetadata(clone);
  const run = (...args) => {
    expect(read(join(clone, '.git/config'), 16 * 1024).out.equals(configBytes));
    return gitRead(clone, ...args);
  };
  const identity = () => {
    expect(run('rev-parse', '--show-toplevel') === clone + '\n'
      && run('rev-parse', '--verify', 'HEAD^{commit}') === head + '\n'
      && run('rev-parse', '--verify', 'HEAD^{tree}') === tree + '\n'
      && run('rev-parse', '--verify', 'refs/remotes/origin/' + branch + '^{commit}') === head + '\n');
  };
  identity();
  const commit = Buffer.from(run('cat-file', 'commit', head));
  expect(objectId('commit', commit) === head && commit.toString('utf8').startsWith('tree ' + tree + '\n'));
  const out = run('ls-tree', '-rz', '--full-tree', tree).split('\0');
  expect(out.pop() === '' && out.length > 0 && out.length <= 8192);
  const files = new Map();
  const dirs = new Set();
  const records = [];
  for (const record of out) {
    const match = /^(100644|100755) blob ([0-9a-f]{40})\t([^\p{C}]+)$/u.exec(record);
    expect(match);
    const [, mode, oid, path] = match;
    expect(path.split('/').length <= 64 && path.split('/').every(n => n && !['.', '..', '.git', '.codex'].includes(n.toLowerCase()))
      && !files.has(path) && path.toLowerCase() !== target);
    files.set(path, { oid, mode });
    records.push(path);
    for (let d = dirname(path); d !== '.'; d = dirname(d)) dirs.add(d);
  }
  expect(dirs.has('docs/v2'));
  checkTree(files, dirs);
  return { files, dirs, records, run, identity };
}

function checkIndex({ files, records, run }) {
  const staged = records.map(path => {
    const { oid, mode } = files.get(path);
    return mode + ' ' + oid + ' 0\t' + path + '\0';
  }).join('');
  expect(run('rev-parse', '--shared-index-path') === ''
    && run('ls-files', '--stage', '-z') === staged
    && run('ls-files', '-v', '-z') === records.map(path => 'H ' + path + '\0').join(''));
}

function checkFiles(root, { files, dirs }) {
  let total = 0;
  let count = 0;
  const seen = new Set();
  function walk(path) {
    expect(++count <= 16_384 && path.split('/').length <= 64);
    const dir = join(root, path);
    directory(dir);
    for (const name of entries(dir)) {
      const rel = path ? path + '/' + name : name;
      if (rel === '.git') continue;
      if (dirs.has(rel)) { walk(rel); continue; }
      // Check membership before opening anything that might be a secret.
      const pinned = files.get(rel);
      expect(pinned && !seen.has(rel));
      const { out, mode } = read(join(dir, name), Math.min(16 * MiB, 64 * MiB - total));
      total += out.length;
      const oid = objectId('blob', out);
      expect(oid === pinned.oid && ((mode & 0o111n) !== 0n ? '100755' : '100644') === pinned.mode);
      seen.add(rel);
    }
  }
  walk('');
  expect(seen.size === files.size);
}

const checks = {
  workerRoot: 'UNKNOWN', checkoutPins: 'UNKNOWN', glossaryAbsent: 'UNKNOWN', cleanCheckout: 'UNKNOWN',
  realExecutionWorktree: 'UNKNOWN', liveWorkerIsolation: 'UNKNOWN', v1Exclusion: 'UNKNOWN',
  providerSpendControl: 'UNKNOWN', includedCapacity: 'UNKNOWN', liveExecutionEntry: 'UNKNOWN',
  independentExitAndEffects: 'UNKNOWN', operatorApproval: 'UNKNOWN',
};
function check(key, action) {
  try {
    const result = action();
    checks[key] = 'PASS';
    return result;
  } catch {
    checks[key] = 'UNVERIFIED';
    throw Error('preflight_blocked');
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  process.stdout.write('Usage: node v2-pilot-preflight.mjs --worker-root /absolute/self-host-pilot/worker\n'
    + 'Read-only inspection of #61 prepared checkout; never authorizes or runs the pilot.\n');
} else {
  let valid = false;
  try {
    const root = check('workerRoot', () => {
      const input = args[1];
      expect(args.length === 2 && args[0] === '--worker-root' && input.length <= 1024
        && isAbsolute(input) && input !== '/' && normalize(input) === input && !input.endsWith('/')
        && !/\p{C}/u.test(input) && process.getuid?.() > 0 && basename(input) === 'worker'
        && basename(dirname(input)) === 'self-host-pilot' && (directory(input).mode & 0o7777n) === 0o700n
        && (directory(dirname(input)).mode & 0o7777n) === 0o700n);
      return input;
    });
    const clone = join(root, 'clone-' + head.slice(0, 8));
    const pins = check('checkoutPins', () => {
      directory(clone);
      return checkPins(clone);
    });
    check('glossaryAbsent', () => {
      directory(join(clone, 'docs'));
      const docs = join(clone, 'docs/v2');
      directory(docs);
      expect(!entries(docs).some(n => 'docs/v2/' + n.toLowerCase() === target));
    });
    check('cleanCheckout', () => {
      checkIndex(pins);
      checkFiles(clone, pins);
      checkIndex(pins);
      pins.identity();
    });
    valid = true;
  } catch {
    // Deliberately omit exception strings and paths from machine-readable output.
  }
  process.stdout.write(JSON.stringify({
    schemaVersion: 1, issue: 61, platform: process.platform,
    expectedHead: head, expectedTree: tree, checks, launch: 'NO-GO',
  }, null, 2) + '\n');
  // Zero is used for --help only. Do not chain this preflight to a launcher.
  process.exitCode = valid ? 3 : 2;
}
