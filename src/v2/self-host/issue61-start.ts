import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { glossaryIssue61, glossaryRepository } from './scope.ts';
import { inspectGlossary, type GlossarySite } from './worker-checkout.ts';

// Read-only snapshot for FIRST initialization only. Never generate IDs, create
// a ledger or infer a grant from an empty directory. Reopening requires the
// existing position and operator reconciliation, not this check.
export function inspectIssue61Start(isolatedRoot: string) {
  const root = join(isolatedRoot, 'worker');
  const site: GlossarySite = Object.freeze({
    git: '/usr/bin/git', root, clone: join(root, 'clone-554ed330'), tree: join(root, 'work-issue61'),
    repository: Object.freeze({ host: 'github.com', fullName: glossaryRepository, repositoryId: glossaryIssue61.repositoryId }),
    base: glossaryIssue61.base,
  });
  function inspectRoot() {
    const stat = lstatSync(isolatedRoot, { bigint: true });
    if (!isolatedRoot.endsWith('/self-host-pilot') || realpathSync(isolatedRoot) !== isolatedRoot
      || !stat.isDirectory() || stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o7077n)) {
      throw new Error('pilot_isolation');
    }
    if (readdirSync(isolatedRoot).some(name => /^(scheduler|request|narrative)\.sqlite/i.test(name))) {
      throw new Error('pilot_reconciliation_required');
    }
    return [stat.dev, stat.ino, stat.ctimeNs].join(':');
  }
  const before = inspectRoot();
  const clean = inspectGlossary(site, 'clean');
  const tree = execFileSync(site.git, ['--no-optional-locks', 'rev-parse', '--verify', site.base + '^{tree}'], {
    cwd: site.tree, encoding: 'utf8', timeout: 5000, maxBuffer: 4096, stdio: ['ignore','pipe','pipe'],
    env: { HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  if (tree !== 'b0a1e86ef90a00bc4024815de90adfb6b06dfc3f\n') throw new Error('pilot_base_tree');
  if (before !== inspectRoot()) throw new Error('pilot_isolation');
  return Object.freeze({ site, clean });
}
