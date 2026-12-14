import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { parseId, type RunSpec, type Task } from '../model.ts';
import { copyData } from '../project-registry/policy.ts';
import { issue61OneShot } from '../quota-manager/contract.ts';
import type { Policy, Ticket } from '../scheduler/ports.ts';
import { glossaryBaseBranch, glossaryIssue61, glossaryPath, glossaryPrompt, glossaryRepository } from './scope.ts';

const numeric = /^[1-9][0-9]{0,19}$/;
const sha = /^[0-9a-f]{40}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
export const pilotLabel = /^[A-Za-z0-9][A-Za-z0-9_.:+-]{0,95}$/;
const emptyDiff = 'sha256:' + createHash('sha256').update('').digest('hex');
const guard = (condition: unknown, reason = 'pilot_plan') => { if (!condition) throw new Error(reason); };

function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) frozen(item);
    Object.freeze(value);
  }
  return value;
}

export type PilotPlan = Readonly<{
  version: 1; id: string; repository: typeof glossaryRepository; baseBranch: typeof glossaryBaseBranch;
  repositoryId: string; issueNumber: number; issueExternalId: string; issueDigest: string;
  actorId: string; task: Task; spec: RunSpec;
}>;
export type PinnedPilot = Readonly<{ plan: PilotPlan; policy: Policy; key: string; ticket: Ticket }>;

/** Single fixed prompt. Neither the Issue body nor a browser request may
 * supply text, a route, a new Attempt identifier, a destination, or resume. */
export function pinPilot(input: PilotPlan, limits: Policy): PinnedPilot {
  const plan = frozen(copyData(input)), policy = frozen(copyData(limits));
  guard(Object.keys(plan).sort().join(' ') ===
    'actorId baseBranch id issueDigest issueExternalId issueNumber repository repositoryId spec task version');
  const { spec, task } = plan, route = spec.route;
  guard(plan.version === 1 && plan.repository === glossaryRepository && plan.baseBranch === glossaryBaseBranch
    && typeof plan.repositoryId === 'string' && numeric.test(plan.repositoryId)
    && typeof plan.issueExternalId === 'string' && numeric.test(plan.issueExternalId)
    && typeof plan.issueDigest === 'string' && digest.test(plan.issueDigest)
    && Number.isSafeInteger(plan.issueNumber) && plan.issueNumber > 0
    && typeof plan.actorId === 'string' && pilotLabel.test(plan.actorId));
  const ids = [plan.id, task.id, task.projectId, task.issueId, spec.attemptId, spec.reservationId,
    route.agentId, route.providerId, policy.machineId];
  for (const id of ids) parseId(id);
  guard(new Set(ids).size === ids.length && task.id === spec.scope.taskId
    && task.projectId === spec.scope.projectId && task.issueId === spec.scope.issueId
    && Number.isSafeInteger(task.policyRevision) && task.policyRevision >= 1 && task.policyRevision === spec.scope.policyRevision
    && task.generation === 1 && task.revision === 0 && task.status === 'queued' && task.attemptCount === 0
    && task.attemptId === null && task.sessionId === null && task.checkpointId === null
    && task.lastOutcome === null && task.draftPrId === null && task.publication === null
    && task.repairBudget === 0 && task.repairsUsed === 0);
  guard(spec.intent.kind === 'fresh' && spec.stage === 'implement' && spec.version === 1
    && typeof spec.diff.head === 'string' && spec.diff.base === spec.diff.head
    && sha.test(spec.diff.head) && spec.diff.digest === emptyDiff
    && Number.isSafeInteger(spec.expiresAt) && spec.expiresAt > 0
    && Number.isSafeInteger(spec.maxInputBytes) && spec.maxInputBytes >= Buffer.byteLength(glossaryPrompt) && spec.maxInputBytes <= 32 * 1024
    && typeof route.model === 'string' && pilotLabel.test(route.model) && typeof route.effort === 'string' && pilotLabel.test(route.effort)
    && route.backend.kind === 'remote' && route.backend.spend === 'included_only');
  if (route.backend.kind !== 'remote') throw new Error('pilot_route');
  const { profile, quotaPoolIds } = route.backend;
  parseId(profile.accountId); parseId(profile.profileId);
  guard(Number.isSafeInteger(profile.generation) && profile.generation >= 1 && Array.isArray(quotaPoolIds)
    && quotaPoolIds.length === 2 && new Set(quotaPoolIds).size === quotaPoolIds.length);
  quotaPoolIds.forEach(pool => parseId(pool));
  guard(policy.slots === 1 && policy.providers.length === 1 && policy.providers[0]?.id === route.providerId
    && policy.providers[0].slots === 1 && policy.repositories.length === 1
    && policy.repositories[0]?.id === plan.repositoryId && policy.repositories[0].projectId === task.projectId);
  const quota = policy.quota;
  guard(quota && quota.routes.length === 1 && equal(quota.routes[0]?.route, route) && quota.routes[0]?.maxCostMicros === 0
    && quota.pools.length === quotaPoolIds.length
    && quota.pools.filter(p => p.window === 'short').length === 1 && quota.pools.filter(p => p.window === 'week').length === 1
    && new Set(quota.pools.map(p => p.id)).size === quotaPoolIds.length && quota.pools.every(p =>
      p.providerId === route.providerId && quotaPoolIds.includes(p.id) && equal(p.accountIds, [profile.accountId]))
    && quota.budgets.length === 1 && quota.budgets[0]?.providerId === route.providerId
    && equal(quota.budgets[0].accountIds, [profile.accountId]) && quota.budgets[0].capMicros === 0
    && quota.budgets[0].spentMicros === 0 && quota.budgets[0]?.extraSpendAuthorized !== true, 'pilot_budget');
  if (quota?.routes[0]?.capacityMode === issue61OneShot) {
    const binding = glossaryIssue61;
    guard(plan.repositoryId === binding.repositoryId && plan.issueNumber === binding.issueNumber
      && plan.issueExternalId === binding.issueExternalId && plan.issueDigest === binding.issueDigest
      && spec.diff.base === binding.base, 'pilot_local_attempt_scope');
  }
  const key = 'sha256:' + createHash('sha256').update(JSON.stringify([glossaryPath, plan, policy, glossaryPrompt])).digest('hex');
  return Object.freeze({ plan, policy, key, ticket: Object.freeze({ task, spec, priority: 0,
    input: Object.freeze({ kind: 'fresh' as const, prompt: glossaryPrompt }) }) });
}
