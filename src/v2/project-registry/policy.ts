import { isDeepStrictEqual, types } from 'node:util';
import { parseId } from '../model.ts';
import type { ApprovalTarget, Id, Revision, RunRoute, RunSpec, Worktree } from '../model.ts';

export type Repository = Readonly<{ host: 'github.com'; repositoryId: string; fullName: string }>;
export type Clone = Readonly<{ identity: string; gitCommonDirIdentity: string; origin: string }>;
export type Stage = RunSpec['stage'];
type Category = Extract<ApprovalTarget, { operation: 'implement' | 'publish' }>['category'];

/** Installed by the controller, not inferred from a checkout, label, Issue or Agent. */
export type Profile = Readonly<{
  repositoryId: string;
  id: string;
  revision: Revision;
  routes: readonly Readonly<{ id: string; route: RunRoute }>[];
  checks: readonly string[];
  implement: readonly Category[];
  publish: readonly Category[];
}>;

export type Issue = Readonly<{
  id: Id<'issue'>;
  number: number;
  externalId: string;
  base: string;
  worktree: Worktree;
  override: Readonly<{ actorId: string; routeId: string }> | null;
}>;

export type Project = Readonly<{
  id: Id<'project'>;
  repository: Repository;
  clone: Clone;
  baseRef: string;
  concurrency: 1;
  policyRevision: Revision;
  profileId: string;
  checks: readonly string[];
  routes: readonly string[];
  defaultRoute: string;
  stageRoutes: Partial<Readonly<Record<Stage, string>>>;
  issues: readonly Issue[];
}>;

export function requirePolicy(ok: unknown, reason = 'project_policy'): asserts ok {
  if (!ok) throw new Error(reason);
}

// Reject executable or non-JSON fields before reading them. Never keep references into input buffers.
export function copyData<T>(input: T): T {
  let budget = 32768;
  function visit(value: unknown, depth: number) {
    requirePolicy(--budget >= 0 && depth <= 12);
    if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value)) return;
    if (typeof value === 'string') {
      requirePolicy(value.length <= 4096);
      return;
    }
    requirePolicy(typeof value === 'object' && !types.isProxy(value));
    const array = Array.isArray(value);
    requirePolicy(Object.getPrototypeOf(value) === (array ? Array.prototype : Object.prototype));
    const names = Reflect.ownKeys(value);
    if (array) requirePolicy(names.length === value.length + 1 && value.length <= 4096);
    for (const [i, key] of names.entries()) {
      if (array && key === 'length') continue;
      const item = Object.getOwnPropertyDescriptor(value, key);
      requirePolicy(typeof key === 'string' && (!array || key === String(i))
        && item?.enumerable && Object.hasOwn(item, 'value'));
      visit(item.value, depth + 1);
    }
  }
  visit(input, 0);
  return structuredClone(input);
}

export function fields(value: object, expected: string) {
  const names = expected.split(' ');
  requirePolicy(value && !Array.isArray(value) && Object.keys(value).length === names.length
    && names.every(name => Object.hasOwn(value, name)));
}

export const token = (v: string) => typeof v === 'string' && /^\S{1,512}$/.test(v) && !/\p{C}/u.test(v);
const key = (v: string) => typeof v === 'string' && /^[a-z][a-z0-9._:-]{0,79}$/.test(v);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const decimal = (s: string) => typeof s === 'string' && /^[1-9][0-9]{0,19}$/.test(s);
export const unique = (values: readonly string[]) =>
  Array.isArray(values) && new Set(values).size === values.length;
export const stage = (s: string) => ['plan', 'implement', 'repair'].includes(s);

export function checkRoute(route: RunRoute) {
  fields(route, 'agentId providerId model effort backend');
  parseId(route.agentId);
  parseId(route.providerId);
  requirePolicy(token(route.model) && (route.effort === null || token(route.effort)));
  const backend = route.backend;
  if (backend.kind === 'remote') {
    fields(backend, 'kind profile quotaPoolIds spend');
    fields(backend.profile, 'accountId profileId generation namespace');
    parseId(backend.profile.accountId);
    parseId(backend.profile.profileId);
    requirePolicy(positive(backend.profile.generation) && token(backend.profile.namespace)
      && ['included_only', 'explicit_budget'].includes(backend.spend)
      && unique(backend.quotaPoolIds) && backend.quotaPoolIds.length);
    backend.quotaPoolIds.forEach(parseId);
  } else {
    fields(backend, 'kind capacityId modelDigest effectiveContextTokens');
    requirePolicy(backend.kind === 'local' && token(backend.modelDigest) && positive(backend.effectiveContextTokens));
    parseId(backend.capacityId);
  }
}

export function checkProfile(p: Profile) {
  fields(p, 'repositoryId id revision routes checks implement publish');
  requirePolicy(decimal(p.repositoryId) && key(p.id) && positive(p.revision)
    && unique(p.checks) && p.checks.length && p.checks.every(key)
    && Array.isArray(p.routes) && p.routes.length && unique(p.routes.map(r => r.id)));
  for (const r of p.routes) {
    fields(r, 'id route');
    requirePolicy(key(r.id));
    checkRoute(r.route);
  }
  for (const list of [p.implement, p.publish]) {
    requirePolicy(unique(list) && list.every(c => ['db', 'auth', 'permission', 'security', 'tenant', 'retention'].includes(c)));
  }
}

export function checkRepository(repo: Repository) {
  fields(repo, 'host repositoryId fullName');
  // Gate v2 keys by numeric ID only. Do not admit a second host into this namespace.
  requirePolicy(repo.host === 'github.com' && decimal(repo.repositoryId) && typeof repo.fullName === 'string'
    && /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_][a-z\d._-]{0,99}$/.test(repo.fullName)
    && !repo.fullName.endsWith('.git'), 'repository_identity');
}

export function checkRef(ref: string) {
  requirePolicy(typeof ref === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.\/-]{0,199}$/.test(ref)
    && ref !== 'HEAD' && !ref.startsWith('refs/') && !ref.startsWith('v2/publish/') && !ref.includes('..')
    && ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock')),
  'base_ref');
}

export function checkProject(project: Project, profile: Profile) {
  fields(project, 'id repository clone baseRef concurrency policyRevision profileId checks routes defaultRoute stageRoutes issues');
  parseId(project.id);
  checkRepository(project.repository);
  checkRef(project.baseRef);
  const { clone, routes, stageRoutes, issues } = project;
  fields(clone, 'identity gitCommonDirIdentity origin');
  requirePolicy(token(clone.identity) && token(clone.gitCommonDirIdentity)
    && clone.origin === 'https://github.com/' + project.repository.fullName + '.git', 'clone_identity');
  requirePolicy(project.concurrency === 1 && isDeepStrictEqual(project.checks, profile.checks)
    && unique(routes) && routes.every(name => profile.routes.some(r => r.id === name))
    && routes.includes(project.defaultRoute) && typeof stageRoutes === 'object' && !Array.isArray(stageRoutes)
    && Object.entries(stageRoutes).every(([s, name]) => stage(s) && routes.includes(name)));
  requirePolicy(Array.isArray(issues) && unique(issues.map(i => i.id)) && unique(issues.map(i => String(i.number)))
    && unique(issues.map(i => i.externalId)) && unique(issues.map(i => i.worktree.identity)), 'issue_collision');
  for (const issue of issues) {
    fields(issue, 'id number externalId base worktree override');
    parseId(issue.id);
    fields(issue.worktree, 'identity gitCommonDirIdentity');
    requirePolicy(decimal(issue.externalId) && positive(issue.number) && token(issue.base)
      && token(issue.worktree.identity) && issue.worktree.identity !== clone.identity
      && issue.worktree.gitCommonDirIdentity === clone.gitCommonDirIdentity, 'issue_binding');
    if (issue.override !== null) {
      fields(issue.override, 'actorId routeId');
      requirePolicy(token(issue.override.actorId) && routes.includes(issue.override.routeId), 'unauthorized_override');
    }
  }
}
