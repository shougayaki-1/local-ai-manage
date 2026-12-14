import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { Diff, Worktree } from '../model.ts';
import { inspectCheckout } from '../project-registry/git.ts';
import { checkRepository, copyData, fields, type Clone, type Repository } from '../project-registry/policy.ts';
import { glossaryBaseBranch, glossaryLimit, glossaryPath, glossaryRepository } from './scope.ts';
export { glossaryPath, glossaryLimit };
const checksum = (bytes: string | Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const sha1 = (head: string) => typeof head === 'string' && /^[a-f0-9]{40}$/.test(head);
const maxFile = 16 * 1024 * 1024;

function requireCheck(ok: unknown): asserts ok {
  if (!ok) throw new Error('glossary_unverified');
}

/** Canonical complete one-file patch. Its checksum, not the raw file checksum,
 * is both Checkpoint.artifactDigest and Diff.digest in review-narrative. */
export function glossaryPatch(content: string) {
  requireCheck(typeof content === 'string' && Buffer.byteLength(content) <= glossaryLimit
    && Buffer.from(content).toString('utf8') === content && !!content.trim() && content.endsWith('\n')
    && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(content.replaceAll('\n', '').replaceAll('\t', '')));
  const lines = content.slice(0, -1).split('\n');
  const body = ['diff --git a/' + glossaryPath + ' b/' + glossaryPath, 'new file mode 100644',
    '--- /dev/null', '+++ b/' + glossaryPath, '@@ -0,0 +1,' + lines.length + ' @@',
    ...lines.map(line => '+' + line), ''].join('\n');
  return Object.freeze({ body, contentDigest: checksum(content), artifactDigest: checksum(body) });
}

/** Trusted controller configuration only. Both dedicated paths are siblings
 * below a private provisioned root. This port never checks out, writes, stages,
 * commits, fetches, cleans or executes repository code. */
export type GlossarySite = Readonly<{
  git: string; root: string; clone: string; tree: string; repository: Repository; base: string;
}>;
type Checkout = Readonly<{
  path: typeof glossaryPath; repositoryId: string; clone: Clone; worktree: Worktree; diff: Diff;
  /** Original tracked file tree, modes and metadata link, excluding the new file. */
  baselineDigest: string;
}>;
export type GlossaryClean = Checkout & { readonly phase: 'clean' };
export type GlossaryCandidate = Checkout & ReturnType<typeof glossaryPatch> & { readonly phase: 'candidate' };
export type GlossaryCommit = Checkout & ReturnType<typeof glossaryPatch> & { readonly phase: 'committed' };
type Compare = Readonly<{ head: string; candidate: GlossaryCandidate }>;
type Phase = 'clean' | 'candidate' | 'committed';

function canonical(path: string, privateRoot = false) {
  const stat = lstatSync(path);
  requireCheck(path !== '/' && isAbsolute(path) && realpathSync(path) === path && !/\p{C}/u.test(path)
    && stat.uid === process.getuid?.() && stat.isDirectory() && !(stat.mode & (privateRoot ? 0o077 : 0o022)));
  return stat.mode & 0o7777;
}

function bytes(path: string, cap: number) {
  const s = lstatSync(path, { bigint: true });
  requireCheck(s.isFile() && s.nlink === 1n && s.uid === BigInt(process.getuid!()) && s.size <= cap
    && !(s.mode & 0o7022n) && realpathSync(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const same = () => {
      const r = fstatSync(fd, { bigint: true });
      return r.ino === s.ino && r.dev === s.dev && r.ctimeNs === s.ctimeNs && r.size === s.size;
    };
    requireCheck(same());
    const data = Buffer.alloc(Number(s.size));
    for (let offset = 0; offset < data.length;) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      requireCheck(n > 0);
      offset += n;
    }
    const after = lstatSync(path, { bigint: true });
    requireCheck(same() && after.dev === s.dev && after.ino === s.ino && after.ctimeNs === s.ctimeNs);
    return { data, mode: Number(s.mode & 0o777n) };
  } finally { closeSync(fd); }
}

function command(site: GlossarySite, ...args: string[]) {
  const out = execFileSync(site.git, ['--no-pager', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false', ...args], {
    cwd: site.tree, timeout: 5000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    env: { HOME: '/nonexistent', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
  });
  const result = out.toString('utf8');
  requireCheck(out.equals(Buffer.from(result)));
  return result;
}

type Entry = { path: string; oid: string; mode: string };
function list(site: GlossarySite, head: string) {
  const records = command(site, 'ls-tree', '-rtz', '--full-tree', head).split('\0');
  requireCheck(records.pop() === '' && records.length > 0 && records.length <= 8192);
  const directories = new Set<string>();
  const expected = new Set<string>();
  const entries: Entry[] = [];
  for (const record of records) {
    const tree = /^040000 tree [a-f0-9]{40}\t([^\p{C}]+)$/u.exec(record);
    if (tree) {
      requireCheck(!directories.has(tree[1]!));
      directories.add(tree[1]!);
      continue;
    }
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t([^\p{C}]+)$/u.exec(record);
    requireCheck(match);
    const [, mode, oid, path] = match;
    requireCheck(path!.split('/').every(name => !!name && !['.', '..', '.git', '.codex'].includes(name.toLowerCase())));
    for (let d = dirname(path!); d !== '.'; d = dirname(d)) expected.add(d);
    entries.push({ path: path!, mode: mode!, oid: oid! });
  }
  requireCheck(equal(directories, expected) && new Set(entries.map(e => e.path)).size === entries.length);
  return entries;
}

function checkIndex(site: GlossarySite, listed: Entry[], phase: Phase) {
  requireCheck(command(site, 'ls-files', '--stage', '-z')
    === listed.map(e => e.mode + ' ' + e.oid + ' 0\t' + e.path + '\0').join(''));
  requireCheck(command(site, 'ls-files', '-v', '-z') === listed.map(e => 'H ' + e.path + '\0').join(''));
  requireCheck(command(site, 'ls-files', '--others', '--exclude-standard', '-z')
    === (phase === 'candidate' ? glossaryPath + '\0' : ''));
}

// Compare every real file against its Git blob, not stat-cache or ignore rules.
// Reject unknown entries (including ignored files, links and empty directories)
// before reading them. The owner must fence concurrent writers independently.
function checkoutFiles(site: GlossarySite, listed: Entry[], phase: Phase) {
  const names = new Map(listed.map(entry => [entry.path, entry]));
  const directories = new Set(['']);
  for (const entry of listed) {
    for (let name = dirname(entry.path); name !== '.'; name = dirname(name)) directories.add(name);
  }
  requireCheck(directories.has('docs/v2'));
  const baseline: unknown[] = [];
  let budget = 64 * 1024 * 1024;
  let candidate: ReturnType<typeof glossaryPatch> | undefined;
  let count = 0;
  function visit(directory: string) {
    requireCheck(++count <= 16384 && directory.split('/').length < 64);
    const dir = join(site.tree, directory);
    baseline.push([directory, canonical(dir)]);
    const entries = readdirSync(dir, { encoding: 'buffer' }).map(data => {
      const name = data.toString('utf8');
      requireCheck(data.equals(Buffer.from(name)));
      return name;
    }).sort();
    for (const name of entries) {
      const relative = directory ? directory + '/' + name : name;
      const file = join(dir, name);
      if (relative === '.git') {
        const { data, mode } = bytes(file, 4096);
        baseline.push([relative, mode, checksum(data)]);
        continue;
      }
      if (directories.has(relative)) { visit(relative); continue; }
      const entry = names.get(relative);
      const target = relative === glossaryPath;
      requireCheck(entry || target && phase === 'candidate');
      const { data, mode } = bytes(file, Math.min(budget, target ? glossaryLimit : maxFile));
      budget -= data.length;
      if (entry) {
        const oid = createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');
        requireCheck(entry.oid === oid && (mode & 0o111 ? '100755' : '100644') === entry.mode);
        names.delete(relative);
      }
      if (target) {
        const text = data.toString('utf8');
        requireCheck(!candidate && phase !== 'clean' && mode === 0o644 && data.equals(Buffer.from(text)));
        candidate = glossaryPatch(text);
      } else baseline.push([relative, mode, checksum(data)]);
    }
  }
  visit('');
  requireCheck(names.size === 0 && (phase === 'clean' ? !candidate : !!candidate));
  return { baselineDigest: checksum(JSON.stringify(baseline)), candidate };
}

function inspect(site: GlossarySite, phase: Phase, compare?: Compare) {
  fields(site, 'git root clone tree repository base');
  checkRepository(site.repository);
  requireCheck(site.repository.fullName === glossaryRepository && sha1(site.base)
    && dirname(site.clone) === site.root && dirname(site.tree) === site.root && site.tree !== site.clone
    && (phase === 'committed' ? !!compare : !compare && ['clean', 'candidate'].includes(phase)));
  canonical(site.root, true);
  canonical(site.clone);
  canonical(site.tree);
  const git = lstatSync(site.git);
  // This Mac host uses only the administrator-installed system Git. Linux
  // disposable fixtures can run in user namespaces with remapped root UID.
  requireCheck(site.git === '/usr/bin/git' && site.git === realpathSync(site.git) && git.isFile()
    && !!(git.mode & 0o111) && !(git.mode & 0o6022) && (process.platform !== 'darwin' || git.uid === 0));
  const common = join(site.clone, '.git');
  canonical(common);
  canonical(join(common, 'worktrees'));
  const gitLink = bytes(join(site.tree, '.git'), 4096).data.toString();
  const link = gitLink.slice('gitdir: '.length, -1);
  requireCheck(gitLink === 'gitdir: ' + link + '\n' && dirname(link) === join(common, 'worktrees'));
  canonical(link);
  requireCheck(bytes(join(link, 'commondir'), 4096).data.toString() === '../..\n'
    && bytes(join(link, 'gitdir'), 4096).data.toString() === join(site.tree, '.git') + '\n');
  // Inspect first, then re-check the whole identity and index after the scan.
  const read = () => inspectCheckout(site.git, site.repository, glossaryBaseBranch, site.clone, site.tree);
  const checkout = read();
  const { clone, worktree, base, head } = checkout;
  requireCheck(base === site.base && sha1(head) && (compare ? head === compare.head && head !== base : head === base));
  const dir = command(site, 'rev-parse', '--absolute-git-dir').trimEnd();
  requireCheck(dir === link);
  canonical(dir);
  function checkDetached() {
    requireCheck(bytes(join(dir, 'HEAD'), 128).data.toString() === head + '\n'
      && bytes(join(site.tree, '.git'), 4096).data.toString() === gitLink);
    const files = readdirSync(dir);
    for (const prohibited of ['HEAD.lock', 'index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
      'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_LOG']) requireCheck(!files.includes(prohibited));
  }
  checkDetached();
  const listed = list(site, head);
  const original = compare ? list(site, base) : listed;
  requireCheck(!original.some(item => item.path.toLowerCase() === glossaryPath));
  if (compare) {
    const rawHeaders = command(site, 'cat-file', 'commit', head).split('\n\n', 1)[0]!.split('\n');
    requireCheck(equal(rawHeaders.filter(h => h.startsWith('parent ')), ['parent ' + base])
      && command(site, 'rev-list', '--parents', '-n', '1', head) === head + ' ' + base + '\n'
      && listed.some(item => item.path === glossaryPath && item.mode === '100644')
      && equal(original, listed.filter(item => item.path !== glossaryPath)));
  }
  checkIndex(site, listed, phase);
  const { baselineDigest, candidate } = checkoutFiles(site, listed, phase);
  checkIndex(site, listed, phase);
  checkDetached();
  requireCheck(equal(checkout, read()));
  const result = Object.freeze({ phase, path: glossaryPath, repositoryId: site.repository.repositoryId,
    clone: Object.freeze(clone), worktree: Object.freeze(worktree), baselineDigest,
    diff: Object.freeze({ base, head, digest: candidate?.artifactDigest ?? checksum('') }), ...candidate });
  if (compare) requireCheck(equal(compare.candidate, { ...result, phase: 'candidate', diff: { ...result.diff, head: base } }));
  return result;
}

export function inspectGlossary(site: GlossarySite, phase: 'clean'): GlossaryClean;
export function inspectGlossary(site: GlossarySite, phase: 'candidate'): GlossaryCandidate;
export function inspectGlossary(site: GlossarySite, phase: 'committed', compare: Compare): GlossaryCommit;
export function inspectGlossary(site: GlossarySite, phase: Phase, compare?: Compare) {
  try { return inspect(copyData(site), phase, structuredClone(compare)); }
  catch { throw new Error('glossary_unverified'); }
}
