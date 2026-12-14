import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectIssue61Start } from '../src/v2/self-host/issue61-start.ts';
import { assembleMacPilot } from '../src/v2/self-host/mac-pilot.ts';
import { pinPilot } from '../src/v2/self-host/plan.ts';
import { glossaryIssue61, glossaryPath, glossaryRepository } from '../src/v2/self-host/scope.ts';
import { pilotFixture } from './fixtures/self-host-pilot.ts';

const source = fileURLToPath(new URL('../', import.meta.url));
const env = { GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', HOME: '/nonexistent' };
const skip = spawnSync('/usr/bin/git', ['cat-file', '-e', glossaryIssue61.base + '^{commit}'],
  { cwd: source, env }).status === 0 ? false : 'Pinned commit absent in shallow checkout';

function setup(t: TestContext) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'private pilot '));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'self-host-pilot'), worker = join(root, 'worker');
  const clone = join(worker, 'clone-554ed330'), tree = join(worker, 'work-issue61');
  mkdirSync(worker, { recursive: true, mode: 0o700 });
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args],
    { cwd: worker, env, stdio: 'pipe' });
  git('clone', '-qn', '--no-hardlinks', source, clone);
  git('-C', clone, 'checkout', '-qd', glossaryIssue61.base);
  git('-C', clone, 'remote', 'set-url', 'origin', 'https://github.com/' + glossaryRepository + '.git');
  git('-C', clone, 'update-ref', 'refs/remotes/origin/develop/v2', glossaryIssue61.base);
  git('-C', clone, 'worktree', 'add', '-qd', tree, glossaryIssue61.base);
  const check = (inspection: string, ...args: string[]) => {
    const p = spawnSync(process.execPath, [join(source, 'scripts/v2-issue61-check.mjs'), '--check', ...args],
      { cwd: root, encoding: 'utf8', env, timeout: 15000 });
    assert.equal(p.stderr, '');
    assert.equal(p.status, inspection === 'clean_local_checkout' ? 2 : 1);
    assert.deepEqual(JSON.parse(p.stdout), { issue: 61, inspection, launch: 'blocked', authority: 'not_checked' });
  };
  return { root, tree, check };
}

test('#61 offline entry checks the real linked product without creating state or accepting options', { skip }, t => {
  const {root, tree, check} = setup(t);
  check('invalid_arguments', '--execute');
  check('invalid_arguments', '--authority=bogus');
  check('clean_local_checkout');
  assert.deepEqual(readdirSync(root), ['worker']);
  chmodSync(root, 0o755);
  check('unverified');
  chmodSync(root, 0o700);
  writeFileSync(join(tree, glossaryPath), 'already present');
  check('unverified');
  writeFileSync(join(root, 'request.sqlite-wal'), 'remnant');
  check('reconciliation_required');
});

test('#61 Mac create refuses missing or inconsistent authority BEFORE OS launch and DB setup', { skip }, async t => {
  const {root} = setup(t);
  const f = await pilotFixture(t, true);
  const {site, clean} = inspectIssue61Start(root);
  const {plan, policy} = f.connection.pinned;
  const pilot = pinPilot({...plan, spec: {...plan.spec, worktree: clean.worktree}}, policy);
  const {services} = f.connection;
  const binaryIdentity = f.denial.binaryIdentity;
  let reads = 0;
  const options = {
    isolatedRoot: root, start: 'create', services, github: {},
    scope: { repositoryId: plan.repositoryId, ownerId: '1', issueNumber: 61, issueExternalId: plan.issueExternalId,
      issueDigest: plan.issueDigest, publisherId: '2', authGeneration: 1, baseSha: site.base },
    worker: {pilot, site, clean, binaryIdentity, binary: '/never', observer: 'fixture', workerId: 'unused'},
    authority: { clock: services.clock, codex: {profile: {agent: {binaryIdentity}}, accountManager: services.accounts,
      credential: { assertObserved() { reads++; } } } },
    permit: () => ({...f.connection.permit('initialize'), isolatedRoot: root, planKey: pilot.key}),
  } as unknown as Parameters<typeof assembleMacPilot>[0];
  assert.throws(() => assembleMacPilot(options), /unverified_mac_pilot/);
  assert.equal(reads, 0);
  assert.throws(() => assembleMacPilot({...options, nativeSpendDenial: () => null}), /observation_unknown/);
  assert.throws(() => assembleMacPilot({...options, nativeSpendDenial: () => f.denial}), /observation_unknown/);
  assert.equal(reads, 2);
  assert.deepEqual(readdirSync(root), ['worker']);
});
