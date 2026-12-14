import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { glossaryPath, type GlossarySite } from '../../src/v2/self-host/worker-checkout.ts';

// Entirely disposable. No clone, network operation, production state, credential or real Worker.
export function workerSite(t: TestContext, parent = realpathSync(tmpdir()),
  fixed?: Readonly<{ repositoryId: string; base: string; source: string }>) {
  const root = mkdtempSync(join(parent, 'isolated glossary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clone = join(root, 'dedicated clone');
  const tree = join(root, 'task');
  const git = realpathSync('/usr/bin/git');
  const run = (cwd: string, ...args: string[]) => execFileSync(git, [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
    ...args,
  ], { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: {
    HOME: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: fixed ? 'file' : '',
  } }).trim();
  const repository = { host: 'github.com', repositoryId: fixed?.repositoryId ?? '101', fullName: 'shougayaki-1/local-ai-manage' } as const;
  if (fixed) {
    // Local product snapshot, explicitly isolated from users and credentials.
    run(root, '-c', 'protocol.file.allow=always', 'clone', '-qn', '--no-hardlinks', fixed.source, clone);
    run(clone, 'checkout', '-qd', fixed.base);
    run(clone, 'remote', 'set-url', 'origin', 'https://github.com/' + repository.fullName + '.git');
  } else {
    run(root, 'init', '-q', '--object-format=sha1', '-b', 'develop/v2', clone);
    mkdirSync(join(clone, 'docs/v2'), { recursive: true });
    writeFileSync(join(clone, 'docs/v2/readme.md'), 'original\n');
    writeFileSync(join(clone, '.gitignore'), '*.ignored\n');
    run(clone, 'add', '.');
    run(clone, 'commit', '-qm', 'synthetic-only');
    run(clone, 'remote', 'add', 'origin', 'https://github.com/' + repository.fullName + '.git');
  }
  const base = run(clone, 'rev-parse', 'HEAD');
  run(clone, 'update-ref', 'refs/remotes/origin/develop/v2', base);
  run(clone, 'worktree', 'add', '-qd', tree, base);
  const site: GlossarySite = { git, root, clone, tree, repository, base };
  const target = join(tree, glossaryPath);
  const tracked = join(tree, 'docs/v2/readme.md');
  const content = '# 用語集\n\n- 照合待ち：結果が確認できるまで待機。\n';
  function write(value: string | Buffer = content) {
    writeFileSync(target, value);
    chmodSync(target, 0o644);
  }
  function commit() {
    run(tree, 'add', '--', glossaryPath);
    run(tree, 'commit', '-qm', 'fixture: separately authorized local commit');
    return run(tree, 'rev-parse', 'HEAD');
  }
  return { site, tree, clone, root, tracked, content, target, write, commit, git: (...args: string[]) => run(tree, ...args) };
}
