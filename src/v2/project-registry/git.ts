import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { checkRef, checkRepository, requirePolicy } from './policy.ts';
import type { Clone, Repository } from './policy.ts';
import type { Worktree } from '../model.ts';

type Checkout = Readonly<{ clone: Clone; worktree: Worktree; base: string; head: string }>;

function identity(path: string) {
  const s = lstatSync(path, { bigint: true });
  requirePolicy(s.isDirectory() && isAbsolute(path) && realpathSync(path) === path && !/\p{C}/u.test(path));
  return createHash('sha256').update(JSON.stringify([path, String(s.dev), String(s.ino), String(s.birthtimeNs)])).digest('hex');
}

/**
 * Controller-only, before admission: inspect an enrolled dedicated clone and a linked worktree.
 * Both Git metadata and the absolute executable path are administrator-owned, never read from Issues.
 * Does not fetch, checkout, run hooks, calculate the dirty diff or certify GitHub permissions.
 */
export function inspectCheckout(git: string, repository: Repository, baseRef: string, clone: string, tree: string): Checkout {
  checkRepository(repository);
  checkRef(baseRef);
  const read = (cwd: string, ...args: string[]) => {
    const out = execFileSync(git, ['--no-pager', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false', ...args], {
      cwd, timeout: 5000, maxBuffer: 16384, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    });
    requirePolicy(out.endsWith('\n') && !/\p{C}/u.test(out.slice(0, -1)));
    return out.slice(0, -1);
  };
  try {
    requirePolicy(isAbsolute(git) && tree !== clone && !tree.startsWith(clone + sep) && !clone.startsWith(tree + sep));
    const root = identity(clone);
    const linked = identity(tree);
    const common = join(clone, '.git');
    const gitCommonDirIdentity = identity(common);
    const origin = 'https://github.com/' + repository.fullName + '.git';
    for (const path of [clone, tree]) {
      requirePolicy(read(path, 'rev-parse', '--show-toplevel') === path
        && read(path, 'rev-parse', '--path-format=absolute', '--git-common-dir') === common
        && read(path, 'remote', 'get-url', '--all', 'origin') === origin
        && read(path, 'remote', 'get-url', '--push', '--all', 'origin') === origin);
    }
    const gitDir = read(tree, 'rev-parse', '--absolute-git-dir');
    const backlink = join(gitDir, 'gitdir');
    requirePolicy(dirname(gitDir) === join(common, 'worktrees') && realpathSync(gitDir) === gitDir
      && lstatSync(join(tree, '.git')).isFile() && lstatSync(backlink).isFile() && lstatSync(backlink).size <= 4096
      && readFileSync(backlink, 'utf8') === join(tree, '.git') + '\n');
    const base = read(clone, 'rev-parse', '--verify', 'refs/remotes/origin/' + baseRef + '^{commit}');
    const head = read(tree, 'rev-parse', '--verify', 'HEAD^{commit}');
    requirePolicy([base, head].every(hash => /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(hash)));
    requirePolicy(read(tree, 'rev-list', '--count', head + '..' + base) === '0');
    requirePolicy(identity(clone) === root && identity(tree) === linked && identity(common) === gitCommonDirIdentity);
    return { clone: { identity: root, gitCommonDirIdentity, origin },
      worktree: { identity: linked, gitCommonDirIdentity }, base, head };
  } catch {
    throw new Error('checkout_unverified');
  }
}
