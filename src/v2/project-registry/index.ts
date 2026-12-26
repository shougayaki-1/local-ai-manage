import { isDeepStrictEqual } from 'node:util';
import { isTimestamp, sameDiff, sameRoute, sameWorktree } from '../authority.ts';
import type { DispatchFacts } from '../authority.ts';
import { parseId } from '../model.ts';
import type { ApprovalTarget, Diff, EpochMs, Id, Revision, RunSpec, TaskScope, Worktree } from '../model.ts';
import type { Clock } from '../ports.ts';
import { checkProfile, checkProject, checkRoute, copyData, fields, requirePolicy, stage, token, unique } from './policy.ts';
import type { Clone, Issue, Profile, Project, Repository, Stage } from './policy.ts';

export type { Clone, Issue, Profile, Project, Repository, Stage } from './policy.ts';

/** One trusted controller snapshot. Read under the same repository admission as policy/control mutations. */
export type ProjectObservation = Readonly<{
  revision: Revision;
  observedAt: EpochMs;
  validUntil: EpochMs;
  projectId: Id<'project'>;
  policyRevision: Revision;
  state: 'enabled' | 'paused' | 'disabled';
  repository: Repository;
  clone: Clone;
  baseRef: string;
  issueId: Id<'issue'>;
  issueNumber: number;
  issueExternalId: string;
  eligible: boolean;
  authorizedOverride: Issue['override'];
  worktree: Worktree;
  diff: Diff;
  profileId: string;
  checks: readonly string[];
  permittedRoutes: readonly string[];
  canLaunch: boolean;
  canVerify: boolean;
  canPublish: boolean;
  draftOnly: boolean;
  deploymentDisabled: boolean;
}>;

export interface ProjectPort {
  /** Current verified evidence, or null on missing, stale or ambiguous binding. No external I/O here. */
  read(projectId: Id<'project'>, issueId: Id<'issue'>): ProjectObservation | null;
}

type Registered = { project: Project; profile: Profile };
type ProjectFacts = Pick<DispatchFacts, 'now' | 'approvedRoute' | 'observedWorktree' | 'observedDiff'
  | 'projectPaused' | 'projectEnabled' | 'requiredApprovals'> & Readonly<{ projectValidUntil: number }>;

export class ProjectRegistry {
  readonly #catalog: readonly Profile[];
  readonly #port: ProjectPort;
  readonly #clock: Clock;
  readonly #projects = new Map<Id<'project'>, Registered>();
  readonly #heads = new Map<Id<'project'>, {
    revision: number; observedAt: number; conflict: boolean;
    views: Map<Id<'issue'>, ProjectObservation>;
  }>();
  #latestRead = 0;

  constructor(catalog: readonly Profile[], port: ProjectPort, clock: Clock) {
    this.#catalog = copyData(catalog);
    requirePolicy(Array.isArray(this.#catalog));
    this.#catalog.forEach(checkProfile);
    requirePolicy(unique(this.#catalog.map(p => JSON.stringify([p.repositoryId, p.id, p.revision]))), 'duplicate_profile');
    this.#port = port;
    this.#clock = clock;
  }

  /** Apply a committed controller policy projection. This API never accepts Issue metadata. */
  register(input: Project, expectedRevision: Revision | null = null) {
    const project = copyData(input);
    const { repository, id, issues, clone } = project;
    const profile = this.#catalog.find(p => p.repositoryId === repository.repositoryId
      && p.id === project.profileId && p.revision === project.policyRevision);
    requirePolicy(profile, 'unknown_profile');
    checkProject(project, profile);
    const previous = this.#projects.get(id)?.project;
    requirePolicy((previous?.policyRevision ?? null) === expectedRevision, 'stale_policy');
    if (previous) {
      requirePolicy(previous.policyRevision < project.policyRevision
        && previous.repository.repositoryId === repository.repositoryId
        && previous.clone.identity === clone.identity && previous.clone.gitCommonDirIdentity === clone.gitCommonDirIdentity
        && previous.issues.every(old => issues.some(i => i.id === old.id && i.number === old.number
          && i.externalId === old.externalId && sameWorktree(i.worktree, old.worktree))), 'project_rebinding');
    }
    const paths = new Set([clone.identity, ...issues.map(i => i.worktree.identity)]);
    for (const { project: other } of this.#projects.values()) {
      if (other.id === id) continue;
      requirePolicy(other.repository.repositoryId !== repository.repositoryId
        && other.repository.fullName !== repository.fullName && !paths.has(other.clone.identity)
        && other.clone.gitCommonDirIdentity !== clone.gitCommonDirIdentity
        && other.issues.every(old => !paths.has(old.worktree.identity)
          && !issues.some(i => i.id === old.id || i.externalId === old.externalId)), 'project_collision');
    }
    this.#projects.set(id, { project, profile });
  }

  // Ownership must remain discoverable even when disabled, to reconcile and release an old attempt.
  readonly repositoryIdFor = (id: Id<'project'>) => this.#projects.get(id)?.project.repository.repositoryId ?? null;

  #select(scope: TaskScope, requested: Stage) {
    parseId(scope.taskId);
    const registered = this.#projects.get(scope.projectId);
    requirePolicy(registered && registered.project.policyRevision === scope.policyRevision, 'stale_policy');
    const { project, profile } = registered;
    const issue = project.issues.find(i => i.id === scope.issueId);
    requirePolicy(issue && stage(requested), 'issue_binding');
    const selected = issue.override?.routeId ?? project.stageRoutes[requested] ?? project.defaultRoute;
    const choice = profile.routes.find(r => r.id === selected);
    requirePolicy(choice && project.routes.includes(choice.id), 'route_denied');
    return { project, issue, profile, choice };
  }

  /** Candidate only. No fallback and no permission to run from this selection. */
  routeFor(scope: TaskScope, requested: Stage) {
    return structuredClone(this.#select(copyData(scope), requested).choice.route);
  }

  #observe(project: Project, issue: Issue) {
    const head = this.#heads.get(project.id) ?? {
      revision: 0, observedAt: 0, conflict: false, views: new Map<Id<'issue'>, ProjectObservation>(),
    };
    this.#heads.set(project.id, head);
    let current: ProjectObservation;
    let boundRevision = head.revision;
    let now: number;
    try {
      const view = copyData(this.#port.read(project.id, issue.id));
      // A failed clock read must not erase a newer pause or disable revision.
      if (view && view.projectId === project.id && view.issueId === issue.id
        && Number.isSafeInteger(view.revision)) {
        boundRevision = view.revision;
        // On a clock failure retain time evidence already covered by the
        // last trusted clock. Never pin a future or foreign observation.
        if (view.revision > head.revision && isTimestamp(view.observedAt) && view.observedAt <= this.#latestRead)
          head.observedAt = Math.max(head.observedAt, view.observedAt);
      }
      now = this.#clock.now(); // Read after the snapshot, not before.
      requirePolicy(isTimestamp(now) && now >= this.#latestRead, 'clock_rollback');
      this.#latestRead = now;
      requirePolicy(view && this.#projects.get(project.id)?.project === project
        && view.projectId === project.id && view.issueId === issue.id, 'project_unavailable');
      current = view;
      requirePolicy(Number.isSafeInteger(current.revision) && current.revision > 0
        && current.revision >= head.revision, 'observation_replay');
      if (current.revision > head.revision) {
        head.revision = current.revision;
        head.views.clear();
        head.conflict = false;
      }
      fields(current, 'revision observedAt validUntil projectId policyRevision state repository clone baseRef issueId '
        + 'issueNumber issueExternalId eligible authorizedOverride worktree diff profileId checks permittedRoutes '
        + 'canLaunch canVerify canPublish draftOnly deploymentDisabled');
      const previous = head.views.get(issue.id);
      const shared = head.views.values().next().value;
      requirePolicy(!head.conflict && (!previous || isDeepStrictEqual(previous, current))
        && (!shared || shared.state === current.state && shared.policyRevision === current.policyRevision
          && shared.observedAt === current.observedAt && isDeepStrictEqual(shared.repository, current.repository)
          && isDeepStrictEqual(shared.clone, current.clone) && shared.baseRef === current.baseRef
          && shared.profileId === current.profileId && isDeepStrictEqual(shared.checks, current.checks)),
      'observation_replay');
      requirePolicy(isTimestamp(current.observedAt) && current.observedAt >= head.observedAt
        && isTimestamp(current.validUntil) && current.observedAt <= now && now < current.validUntil, 'stale_observation');
      head.observedAt = current.observedAt;
      head.views.set(issue.id, current);
    } catch (error) {
      // A contradictory or unavailable snapshot cannot be cleared by replaying the earlier grant.
      head.revision = Math.max(head.revision, boundRevision);
      head.conflict = true;
      throw error;
    }
    requirePolicy(current.policyRevision === project.policyRevision && current.state === 'enabled'
      && current.eligible === true && current.issueNumber === issue.number && current.issueExternalId === issue.externalId
      && isDeepStrictEqual(current.authorizedOverride, issue.override), 'project_denied');
    requirePolicy(isDeepStrictEqual(current.repository, project.repository) && isDeepStrictEqual(current.clone, project.clone)
      && current.baseRef === project.baseRef && isDeepStrictEqual(current.worktree, issue.worktree)
      && current.diff.base === issue.base, 'checkout_changed');
    requirePolicy(current.profileId === project.profileId && isDeepStrictEqual(current.checks, project.checks),
      'verification_policy');
    return { current, now };
  }

  #check(operation: 'launch' | 'verify' | 'publish', spec: RunSpec, diff: Diff) {
    fields(spec, 'version scope attemptId reservationId fence route capabilityRevision worktree diff sessionNamespace intent stage expiresAt maxInputBytes');
    fields(spec.scope, 'projectId issueId taskId policyRevision');
    fields(spec.worktree, 'identity gitCommonDirIdentity');
    fields(spec.diff, 'base head digest');
    const { project, profile, issue, choice } = this.#select(spec.scope, spec.stage);
    checkRoute(spec.route);
    fields(diff, 'base head digest');
    requirePolicy(spec.version === 1 && spec.diff.base === issue.base && sameWorktree(spec.worktree, issue.worktree)
      && sameRoute(spec.route, choice.route)
      && (spec.route.backend.kind !== 'remote' || spec.sessionNamespace === spec.route.backend.profile.namespace)
      && token(diff.base) && token(diff.head) && token(diff.digest), 'run_binding');
    const { current, now } = this.#observe(project, issue);
    fields(current.diff, 'base head digest');
    requirePolicy(unique(current.permittedRoutes) && current.permittedRoutes.every(name => project.routes.includes(name))
      && current.permittedRoutes.includes(choice.id)
      && sameDiff(current.diff, diff), 'permission_changed');
    if (operation === 'launch') requirePolicy(current.canLaunch === true && isTimestamp(spec.expiresAt)
      && now < spec.expiresAt, 'launch_denied');
    if (operation === 'verify') requirePolicy(current.canVerify === true, 'verification_denied');
    if (operation === 'publish') requirePolicy(current.canPublish === true && current.draftOnly === true
      && current.deploymentDisabled === true, 'publication_denied');
    return { current, now, profile, route: structuredClone(choice.route) };
  }

  launch(input: RunSpec): ProjectFacts {
    const spec = copyData(input);
    const { current, now, profile, route } = this.#check('launch', spec, spec.diff);
    return { now, projectValidUntil: current.validUntil, projectEnabled: true, projectPaused: false, approvedRoute: route,
      observedWorktree: structuredClone(current.worktree), observedDiff: spec.diff,
      requiredApprovals: profile.implement.map(category => ({ operation: 'implement', category, diff: spec.diff })) };
  }

  verification(spec: RunSpec, candidate: Diff) {
    const diff = copyData(candidate);
    const { current, now } = this.#check('verify', copyData(spec), diff);
    return { now, currentDiff: diff, currentPolicyRevision: current.policyRevision,
      profileId: current.profileId, checks: structuredClone(current.checks) };
  }

  publication(spec: RunSpec, candidate: Diff) {
    const diff = copyData(candidate);
    const { current, now, profile } = this.#check('publish', copyData(spec), diff);
    const requiredApprovals: ApprovalTarget[] = profile.publish.map(category => ({ operation: 'publish', category, diff }));
    return { now, currentDiff: diff, currentPolicyRevision: current.policyRevision, requiredApprovals,
      repositoryId: current.repository.repositoryId, issueExternalId: current.issueExternalId,
      issueNumber: current.issueNumber, baseRef: current.baseRef,
      headPrefix: 'v2/publish/', draftOnly: true, deploymentDisabled: true, canPublish: true } as const;
  }
}
