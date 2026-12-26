import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startOwnedExecution } from '../src/v2/execution-ownership/coordinator.ts';
import { approvalCovers } from '../src/v2/authority.ts';
import { ProjectRegistry } from '../src/v2/project-registry/index.ts';
import type { Profile, Project, ProjectObservation } from '../src/v2/project-registry/index.ts';
import { careRecordPolicy } from '../src/v2/project-registry/care-record.ts';
import { inspectCheckout } from '../src/v2/project-registry/git.ts';
import { finalDiff, id, ownedFixture, spec } from './fixtures/owned.ts';
import { projectFixture } from './fixtures/project-registry.ts';

test('Registry: scope, operator-installed profile and clone must agree; reject untrusted keys and commands', () => {
  const { project, profile, port, clock } = projectFixture(spec);
  const registry = new ProjectRegistry([profile], port, clock);
  const issue = project.issues[0]!;
  for (const patch of [
    { profileId: 'invented' }, { checks: [] }, { checks: ['typecheck', 'sh injected'] },
    { repository: { ...project.repository, repositoryId: '0101' } },
    { repository: { ...project.repository, host: 'other.example' } },
    { clone: { ...project.clone, origin: 'https://github.com/fork/repo.git' } },
    { clone: { ...project.clone, origin: 'https://github.com@elsewhere.invalid/fixture/repo.git' } },
    { issues: [{ ...issue, worktree: { ...issue.worktree, gitCommonDirIdentity: 'other' } }] },
    { issues: [{ ...issue, command: 'test' }] }, { routes: ['unknown'] },
    { stageRoutes: { deploy: 'primary' } }, { stageRoutes: { repair: 'other' } },
    { baseRef: '-bad' }, { baseRef: 'release.lock' }, { baseRef: 'a/../victim' }, { baseRef: 'v2/publish/target' },
    { issues: [{ ...issue, override: { routeId: 'new', actorId: 'owner' } }] },
  ]) assert.throws(() => registry.register({ ...project, ...patch } as Project));
  assert.equal(registry.repositoryIdFor(project.id), null);
  registry.register(project);
  assert.equal(registry.repositoryIdFor(project.id), '101');
  assert.throws(() => registry.register({ ...project, id: id<'project'>(123) }), /project_collision/);
  assert.throws(() => registry.routeFor({ ...spec.scope, policyRevision: 1 }, 'plan'), /stale_policy/);
  assert.throws(() => registry.routeFor({ ...spec.scope, issueId: id<'issue'>(333) }, 'plan'), /issue_binding/);
});

test('Registry: one issue per worktree, one external identity per project, no collision across repositories', () => {
  const { project, profile, port, clock } = projectFixture(spec);
  const other = { ...profile, repositoryId: '102' };
  const registry = new ProjectRegistry([profile, other], port, clock);
  const old = project.issues[0]!;
  const issue = { ...old, id: id<'issue'>(31), number: 2, externalId: '1002' };
  assert.throws(() => registry.register({ ...project, issues: [old, issue] }), /issue_collision/);
  registry.register(project);
  const next = { ...project, id: id<'project'>(32),
    repository: { ...project.repository, fullName: 'fixture/other', repositoryId: other.repositoryId },
    clone: { ...project.clone, origin: 'https://github.com/fixture/other.git', identity: 'clone2' }, issues: [issue] };
  assert.throws(() => registry.register(next), /project_collision/);
  const isolated = { ...next, clone: { ...next.clone, gitCommonDirIdentity: 'common-2' },
    issues: [{ ...issue, worktree: { identity: 'other-tree', gitCommonDirIdentity: 'common-2' } }] };
  assert.throws(() => registry.register({ ...isolated, issues: [{ ...isolated.issues[0]!, externalId: old.externalId }] }),
    /project_collision/);
  registry.register(isolated);
  assert.equal(registry.repositoryIdFor(isolated.id), '102');
});

test('Registry: stage and authorized Issue overrides select whole routes, never blend or silently fall back', () => {
  const { project, profile, port, clock, update } = projectFixture(spec);
  const repair = { ...spec.route, model: 'repair-model', effort: 'low' };
  const selected = { ...spec.route, model: 'issue-model', effort: 'high' };
  const catalog = [{ ...profile, routes: [...profile.routes, { id: 'fixed', route: repair }, { id: 'issue', route: selected }] }];
  const policy = { ...project, routes: ['primary', 'fixed', 'issue'], stageRoutes: { repair: 'fixed' } };
  const normal = new ProjectRegistry(catalog, port, clock);
  normal.register(policy);
  assert.deepEqual(normal.routeFor(spec.scope, 'plan'), spec.route);
  assert.deepEqual(normal.routeFor(spec.scope, 'repair'), repair);
  assert.throws(() => normal.launch({ ...spec, stage: 'repair' }), /run_binding/);
  const override = { actorId: 'authorized-user', routeId: 'issue' };
  const registry = new ProjectRegistry(catalog, port, clock);
  registry.register({ ...policy, issues: [{ ...project.issues[0]!, override }] });
  assert.deepEqual(registry.routeFor(spec.scope, 'repair'), selected);
  const requested = { ...spec, route: selected, stage: 'repair' } as const;
  assert.throws(() => registry.launch(requested), /project_denied/);
  update({ authorizedOverride: override });
  assert.throws(() => registry.launch(requested), /permission_changed/);
  update({ permittedRoutes: ['issue'] });
  assert.deepEqual(registry.launch(requested).approvedRoute, selected);
  update({ authorizedOverride: { ...override, actorId: 'changed' } });
  assert.throws(() => registry.publication(requested, spec.diff), /project_denied/);
});

test('Registry: unknown authentication generation, spend, quota or model cannot be substituted', () => {
  const { registry, profile, clock, port } = projectFixture(spec);
  assert.throws(() => registry.launch({ ...spec, sessionNamespace: 'different' }), /run_binding/);
  const modified = { ...spec, command: 'external' };
  assert.throws(() => registry.launch(modified), /project_policy/);
  assert.throws(() => registry.launch({ ...spec, expiresAt: 100 }), /launch_denied/);
  const { backend } = spec.route;
  assert.equal(backend.kind, 'remote');
  for (const other of [
    { ...backend, profile: { ...backend.profile, generation: 2 } },
    { ...backend, profile: { ...backend.profile, profileId: id<'authProfile'>(555) } },
    { ...backend, spend: 'explicit_budget' as const },
    { ...backend, quotaPoolIds: [id<'quotaPool'>(555)] },
  ]) assert.throws(() => registry.launch({ ...spec, route: { ...spec.route, backend: other } }), /run_binding/);
  for (const checks of [['a;code'], ['lint', 'lint'], []]) {
    assert.throws(() => new ProjectRegistry([{ ...profile, checks }], port, clock));
  }
  assert.throws(() => new ProjectRegistry([profile, profile], port, clock), /duplicate_profile/);
});

test('Registry: policy CAS is monotone; updates invalidate previous decisions without changing owner lookup', () => {
  const { project, profile, observation, port, clock, update } = projectFixture(spec);
  const next = { ...profile, revision: 3 };
  const registry = new ProjectRegistry([profile, next], port, clock);
  registry.register(project);
  const updated = { ...project, policyRevision: 3 };
  assert.throws(() => registry.register(updated, 1), /stale_policy/);
  assert.throws(() => registry.register({ ...updated, issues: [] }, 2), /project_rebinding/);
  registry.register(updated, 2);
  assert.throws(() => registry.launch(spec), /stale_policy/);
  const newSpec = { ...spec, scope: { ...spec.scope, policyRevision: 3 } };
  assert.throws(() => registry.launch(newSpec), /project_denied/);
  update({ policyRevision: 3 });
  assert.equal(registry.launch(newSpec).now, 100);
  update({ ...observation, revision: 3, policyRevision: 3, state: 'disabled' });
  assert.throws(() => registry.launch(newSpec), /project_denied/);
  assert.equal(registry.repositoryIdFor(project.id), '101');
});

test('Registry: each boundary rechecks the exact permission, owner, verified policy and diff', () => {
  const { observation: original } = projectFixture(spec);
  const changes: Partial<ProjectObservation>[] = [
    { repository: { ...original.repository, repositoryId: '102' } },
    { repository: { ...original.repository, fullName: 'other/repo' } },
    { clone: { ...original.clone, identity: 'replacement' } }, { state: 'paused' }, { state: 'disabled' },
    { policyRevision: 1 }, { issueExternalId: '999' }, { issueNumber: 2 }, { eligible: false }, { permittedRoutes: [] },
    { worktree: { ...original.worktree, identity: 'other' } }, { baseRef: 'main' },
    { diff: { ...spec.diff, digest: 'different' } }, { profileId: 'untrusted' }, { checks: ['typecheck'] },
    { observedAt: 101 }, { validUntil: 100 },
  ];
  for (const change of changes) {
    const { registry, update } = projectFixture(spec);
    registry.launch(spec);
    update(change);
    assert.throws(() => registry.launch(spec));
    assert.throws(() => registry.publication(spec, spec.diff));
  }
  const { registry, update } = projectFixture(spec);
  update({ diff: finalDiff, canLaunch: false });
  assert.deepEqual(registry.verification(spec, finalDiff).checks, ['typecheck', 'test']);
  assert.equal(registry.publication(spec, finalDiff).issueExternalId, '1001');
  update({ canVerify: false });
  assert.throws(() => registry.verification(spec, finalDiff), /verification_denied/);
  for (const deny of [{ draftOnly: false }, { deploymentDisabled: false }, { canPublish: false }]) {
    update({ ...deny, diff: finalDiff });
    assert.throws(() => registry.publication(spec, finalDiff), /publication_denied/);
    update({ draftOnly: true, deploymentDisabled: true, canPublish: true });
  }
});

test('Registry: revoked or conflicting grants require a new observation, including across clock rollback', () => {
  for (const denial of [{ revision: 1, canLaunch: false }, { revision: 2, observedAt: 99, canPublish: false },
    { revision: 2, canLaunch: false, canPublish: false }]) {
    const { registry, update, observation } = projectFixture(spec);
    registry.launch(spec);
    update(denial);
    assert.throws(() => registry.publication(spec, spec.diff));
    update(observation);
    assert.throws(() => registry.launch(spec));
    update({ revision: 3 });
    registry.launch(spec);
  }
  const { registry, setNow, update } = projectFixture(spec);
  registry.launch(spec);
  setNow(150);
  assert.throws(() => registry.launch(spec), /stale_observation/);
  setNow(120);
  assert.throws(() => registry.publication(spec, spec.diff), /clock_rollback/);
  setNow(151);
  update({ observedAt: 151, validUntil: 200 });
  assert.equal(registry.launch(spec).now, 151);
});

test('Registry: external data and returned projections cannot rewrite policy or feed stale results back', () => {
  const { registry, project, profile, port, clock } = projectFixture(structuredClone(spec));
  const projection = registry.launch(spec);
  Object.assign(projection.observedWorktree, { identity: 'other' });
  Object.assign(projection.approvedRoute, { model: 'other' });
  assert.deepEqual(registry.launch(spec), projectFixture(spec).registry.launch(spec));
  let called = false;
  const accessor = Object.defineProperty({ ...project }, 'id', { get() { called = true; return project.id; } });
  assert.throws(() => registry.register(accessor));
  assert.throws(() => registry.register(new Proxy(project, { get() { called = true; } })));
  assert.equal(called, false);
  Object.assign(profile.routes[0]!.route, { model: 'changed-after-registration' });
  assert.deepEqual(registry.routeFor(spec.scope, 'implement'), spec.route);
  const unavailable = new ProjectRegistry([profile], { read: () => null }, clock);
  unavailable.register(project);
  assert.throws(() => unavailable.launch({ ...spec, route: profile.routes[0]!.route }), /project_unavailable/);
  assert.notEqual(port.read(), null);
});

test('Registry: CareRecord is opt-in, bound to its own repository, command set and approval categories', () => {
  const { profile, project, port, update, clock, registry: generic } = projectFixture(spec);
  const care: Profile = careRecordPolicy('101', profile.revision, profile.routes);
  const registry = new ProjectRegistry([care], port, clock);
  assert.throws(() => registry.register(project), /unknown_profile/);
  registry.register({ ...project, profileId: care.id, checks: care.checks });
  assert.deepEqual(generic.launch(spec).requiredApprovals, []);
  update({ profileId: care.id, checks: care.checks });
  const launch = registry.launch(spec);
  assert.equal(launch.requiredApprovals.length, 6);
  update({ diff: finalDiff });
  const pub = registry.publication(spec, finalDiff);
  const grant = { id: id<'approval'>(75), scope: spec.scope, revision: 1, status: 'granted', source: 'local',
    actorId: 'user', decidedAt: 90, expiresAt: 110, target: pub.requiredApprovals[0]! } as const;
  assert.equal(approvalCovers(grant, spec.scope, pub.requiredApprovals[0]!, pub.now), true);
  assert.equal(approvalCovers(grant, spec.scope, pub.requiredApprovals[1]!, pub.now), false);
  assert.equal(approvalCovers(grant, spec.scope, launch.requiredApprovals[0]!, pub.now), false);
  assert.throws(() => generic.publication(spec, finalDiff), /verification_policy/);
});

test('Registry: actual coordinator rechecks project permission at the final Gate before agent start', async t => {
  for (const revoke of [true, false]) {
    const f = ownedFixture(t);
    const { registry, update } = projectFixture(spec);
    let reads = 0;
    const start = () => startOwnedExecution({ ...f.deps, repositoryIdFor: registry.repositoryIdFor,
      dispatchFacts: () => {
        if (++reads === 3 && revoke) update({ canLaunch: false });
        return { ...f.goodFacts, ...registry.launch(spec) };
      } }, f.intent, f.adapter, { kind: 'fresh', prompt: 'synthetic' }, f.audit);
    if (revoke) await assert.rejects(start);
    else await start();
    assert.equal(reads, 3);
    assert.equal(f.adapter.calls.length, revoke ? 0 : 1);
  }
});

test('Registry: dedicated Git clone and linked tree, no alias, wrong owner, extra push URL or stale base', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'registry-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const run = (cwd: string, ...args: string[]) => execFileSync(git, args, { cwd, encoding: 'utf8',
    env: { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
  const clone = join(root, 'clone');
  const tree = join(root, 'linked tree');
  const { project } = projectFixture(spec);
  run(root, 'init', '-q', '-b', 'develop/v2', clone);
  run(clone, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'test');
  run(clone, 'remote', 'add', 'origin', project.clone.origin);
  run(clone, 'update-ref', 'refs/remotes/origin/develop/v2', 'HEAD');
  run(clone, 'worktree', 'add', '-q', '--detach', tree, 'HEAD');
  const inspect = () => inspectCheckout(git, project.repository, project.baseRef, clone, tree);
  const actual = inspect();
  assert.equal(actual.head, run(tree, 'rev-parse', 'HEAD'));
  assert.equal(actual.head, actual.base);
  assert.equal(actual.clone.gitCommonDirIdentity, actual.worktree.gitCommonDirIdentity);
  assert.notEqual(actual.clone.identity, actual.worktree.identity);
  assert.deepEqual(inspect(), actual);
  const link = join(root, 'alias');
  symlinkSync(tree, link);
  assert.throws(() => inspectCheckout(git, project.repository, project.baseRef, clone, link), /checkout_unverified/);
  assert.throws(() => inspectCheckout(git, project.repository, project.baseRef, clone, clone), /checkout_unverified/);
  assert.throws(() => inspectCheckout(git, { ...project.repository, fullName: 'other/repo' },
    project.baseRef, clone, tree), /checkout_unverified/);
  run(clone, 'remote', 'set-url', '--push', 'origin', 'https://github.com/fixture/fork.git');
  assert.throws(inspect, /checkout_unverified/);
  run(clone, 'remote', 'set-url', '--push', 'origin', project.clone.origin);
  run(clone, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-q', '--allow-empty', '-m', 'new base');
  run(clone, 'update-ref', 'refs/remotes/origin/develop/v2', 'HEAD');
  assert.throws(inspect, /checkout_unverified/);
});

test('Registry: a pause observed during clock rollback fences intervening and same-revision grants', () => {
  for (const state of ['paused', 'disabled'] as const) {
    const { registry, setNow, update } = projectFixture(spec);
    registry.launch(spec);
    setNow(99);
    update({ revision: 3, state });
    assert.throws(() => registry.launch(spec), /clock_rollback/);
    setNow(101);
    for (const revision of [2, 3]) {
      update({ revision, state: 'enabled' });
      assert.throws(() => registry.launch(spec), /observation_replay/);
      assert.throws(() => registry.verification(spec, spec.diff), /observation_replay/);
      assert.throws(() => registry.publication(spec, spec.diff), /observation_replay/);
    }
    update({ revision: 4, observedAt: 101 });
    assert.equal(registry.launch(spec).now, 101);
  }
});

test('Registry: a higher revision cannot predate a bound pause read during clock rollback', () => {
  const { registry, setNow, update } = projectFixture(spec);
  setNow(120);
  registry.launch(spec);
  setNow(110);
  update({ revision: 3, state: 'paused', observedAt: 108 });
  assert.throws(() => registry.launch(spec), /clock_rollback/);
  setNow(121);
  update({ revision: 4, state: 'enabled', observedAt: 102 });
  assert.throws(() => registry.launch(spec), /stale_observation/);
  assert.throws(() => registry.publication(spec, spec.diff));
  update({ revision: 5, observedAt: 121 });
  assert.equal(registry.launch(spec).now, 121);
});

test('Registry: a foreign or future sample cannot pin the project clock during rollback', () => {
  for (const patch of [{ issueId: id<'issue'>(99), observedAt: 115 }, { observedAt: 9999 }]) {
    const { registry, setNow, update, observation } = projectFixture(spec);
    setNow(120);
    registry.launch(spec);
    setNow(110);
    update({ revision: 3, state: 'disabled', ...patch });
    assert.throws(() => registry.launch(spec), /clock_rollback/);
    setNow(121);
    update({ ...observation, revision: 4, observedAt: 102 });
    assert.equal(registry.launch(spec).now, 121);
  }
});
