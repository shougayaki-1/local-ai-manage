import { isDeepStrictEqual as equal } from 'node:util';
import type { Priority } from './actions-contract.ts';
import type { AccountManager } from '../account-manager/index.ts';
import { sameRoute } from '../authority.ts';
import type { Project } from '../project-registry/index.ts';
import type { Runtime, Policy } from '../scheduler/ports.ts';
import { parseId, type RunRoute, type RunSpec, type Task } from '../model.ts';
import type { Observation, AccountStatus, AgentStatus, ProjectStatus, RouteStatus } from './contract.ts';

export type CatalogEntry = {
  project: Project;
  spec: RunSpec;
  title: string | null;
  alias: string | null;
  /** Optional read-only initial backlog; cannot submit work or enact a transition. */
  initialTask?: Task;
  priority?: Priority;
  runtime: Runtime | null;
  account: ReturnType<AccountManager['snapshot']> | null;
};
export type Catalog = {
  backlog: Pick<Task, 'id' | 'projectId' | 'issueId' | 'revision'>[];
  projects: Omit<ProjectStatus, 'gate' | 'status'>[];
  accounts: AccountStatus[];
  agents: AgentStatus[];
};

export function check(value: unknown, code = 'display_binding'): asserts value {
  if (!value) throw new Error(code);
}

export function time(value: number) {
  check(Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15, 'display_time');
  return value;
}

export function observation(now: number, sample: { observedAt: number; validUntil: number } | null,
  absent: Observation['freshness'] = 'unmeasured'): Observation {
  if (!sample) return { freshness: absent, observedAt: null, validUntil: null };
  const { observedAt, validUntil } = sample;
  check(time(observedAt) <= time(now) && time(validUntil) > observedAt, 'display_time');
  return { freshness: now >= validUntil ? 'stale' : 'current', observedAt, validUntil };
}

export function routeView(route: RunRoute): RouteStatus {
  const { backend, agentId, providerId, model, effort } = route;
  return { agentId, providerId, model, effort, accountId: backend.kind === 'remote' ? backend.profile.accountId : null,
    poolIds: backend.kind === 'remote' ? [...backend.quotaPoolIds] : [] };
}

// Never serialize the inputs. In particular the Account probe and runtime
// include private fields and evidence references unrelated to a local view.
export function catalogView(input: readonly CatalogEntry[], policy: Policy, now: number): Catalog {
  const backlog: Catalog['backlog'] = [];
  const projects: Catalog['projects'] = [];
  const agents: AgentStatus[] = [];
  const accounts: AccountStatus[] = [];
  check(input.length && input.length <= 256);
  for (const { project, spec, title, alias, runtime, account, initialTask, priority } of input) {
    const { scope, route } = spec;
    const repo = policy.repositories.find(r => r.projectId === scope.projectId);
    const issue = project.issues.find(i => i.id === scope.issueId);
    check(repo && project.id === repo.projectId && repo.id === project.repository.repositoryId
      && project.policyRevision === scope.policyRevision && issue && equal(issue.worktree, spec.worktree));
    if (initialTask) {
      const { id, projectId, issueId, revision } = initialTask;
      check(initialTask.status === 'queued' && initialTask.attemptId === null && initialTask.attemptCount === 0
        && initialTask.policyRevision === scope.policyRevision && projectId === scope.projectId
        && issueId === scope.issueId && id === scope.taskId);
      backlog.push({ id, projectId, issueId, revision });
    }
    const item = projects.find(p => p.id === project.id) ?? { id: project.id, repositoryId: repo.id,
      repository: project.repository.fullName, policyRevision: project.policyRevision, issues: [] as ProjectStatus['issues'] };
    check(item.repository === project.repository.fullName && item.policyRevision === project.policyRevision
      && !item.issues.some(i => i.id === issue.id));
    if (priority !== undefined) check(initialTask && [1, 2, 3].includes(priority));
    item.issues.push({ id: issue.id, number: issue.number, title, route: routeView(route), waitReason: null, retryAt: null,
      ...(priority !== undefined && { plan: { priority, routeSource: issue.override ? 'issue' : 'project' } }) });
    if (!projects.includes(item)) projects.push(item);
    if (runtime) check(runtime.agent.id === route.agentId && runtime.provider.id === route.providerId
      && runtime.machineId === policy.machineId && runtime.ownerEpoch === repo.ownerEpoch);
    const agent: AgentStatus = { id: parseId(route.agentId), kind: runtime?.agent.kind ?? 'unknown',
      availability: runtime?.agent.availability ?? 'unknown', ...observation(now, runtime, 'unavailable') };
    const known = agents.find(a => a.id === agent.id);
    if (known) check(equal(known, agent));
    else agents.push(agent);
    if (route.backend.kind === 'remote') {
      const { profile } = route.backend;
      check(policy.quota?.routes.some(r => sameRoute(r.route, route)));
      const sample = account?.sample ?? null;
      if (account) check(account.profile.id === profile.profileId && account.profile.accountId === profile.accountId
        && account.profile.agentId === route.agentId && account.profile.generation === profile.generation
        && account.profile.namespace === profile.namespace
        && (sample ? sameRoute(sample.probe.route, route) && account.profile.status === 'authorized'
          : account.profile.status !== 'authorized'));
      const identity: AccountStatus = { id: profile.accountId, alias, providerId: route.providerId,
        auth: account?.profile.status ?? 'unavailable', routes: [routeView(route)],
        ...observation(now, sample, account ? 'unknown' : 'unavailable') };
      const existing = accounts.find(a => a.id === identity.id);
      if (existing) {
        check(equal({ ...existing, routes: [] }, { ...identity, routes: [] }));
        if (!existing.routes.some(r => equal(r, identity.routes[0]))) existing.routes.push(identity.routes[0]!);
      } else accounts.push(identity);
    } else check(!account);
  }
  return { projects, agents, accounts, backlog };
}

export function refresh<T extends Observation>(measured: T, now: number): T {
  return measured.observedAt === null || measured.validUntil === null ? measured
    : { ...measured, ...observation(now, { observedAt: measured.observedAt, validUntil: measured.validUntil }) };
}
