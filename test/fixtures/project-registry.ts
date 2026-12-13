import { ProjectRegistry } from '../../src/v2/project-registry/index.ts';
import type { Project, Profile, ProjectObservation } from '../../src/v2/project-registry/index.ts';
import type { RunSpec } from '../../src/v2/model.ts';

export function projectFixture(spec: RunSpec, repositoryId = '101', now = 100) {
  const { scope, worktree, diff, route } = spec;
  const profile: Profile = { id: 'reviewed-v1', revision: scope.policyRevision, repositoryId,
    routes: [{ id: 'primary', route }], checks: ['typecheck', 'test'], implement: [], publish: [] };
  const issue = { id: scope.issueId, externalId: '1001', number: 1, base: diff.base, worktree, override: null };
  const project: Project = { id: scope.projectId, policyRevision: scope.policyRevision,
    repository: { host: 'github.com', repositoryId, fullName: 'fixture/repo' },
    clone: { identity: 'clone', gitCommonDirIdentity: worktree.gitCommonDirIdentity, origin: 'https://github.com/fixture/repo.git' },
    concurrency: 1, baseRef: 'develop/v2', profileId: profile.id, checks: profile.checks,
    routes: ['primary'], stageRoutes: {}, defaultRoute: 'primary', issues: [issue] };
  const observation: ProjectObservation = { projectId: project.id, state: 'enabled', revision: 1,
    repository: project.repository, policyRevision: project.policyRevision, clone: project.clone, baseRef: project.baseRef,
    issueId: issue.id, issueNumber: issue.number, issueExternalId: issue.externalId, worktree, diff, eligible: true,
    profileId: profile.id, checks: profile.checks, permittedRoutes: project.routes, authorizedOverride: null,
    observedAt: now, validUntil: now + 50, canLaunch: true, canVerify: true, canPublish: true,
    deploymentDisabled: true, draftOnly: true };
  let current = observation;
  const port = { read: () => current };
  const clock = { now: () => now };
  const registry = new ProjectRegistry([profile], port, clock);
  registry.register(project);
  return { registry, project, profile, observation, port, clock,
    update(patch: Partial<ProjectObservation>) { current = { ...current, revision: current.revision + 1, ...patch }; },
    setNow(value: number) { now = value; } };
}
