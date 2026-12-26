import { sameBriefTarget } from './brief-catalog.ts';
import { historyLimit, type RuntimeSnapshot } from './contract.ts';

export const maxSnapshotBytes = 512 * 1024;
export const cursorPattern = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):([1-9][0-9]{0,15}):([0-9a-f]{64})$/;
type Rule = (value: unknown) => boolean;
const object = (schema: Record<string, Rule>): Rule => value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(schema).length !== Object.keys(value).length) return false;
  return Object.keys(schema).every(key => Object.hasOwn(value, key) && schema[key]!((value as Record<string, unknown>)[key]));
};
const one = (choices: string): Rule => value => typeof value === 'string' && choices.split(' ').includes(value);
const list = (check: Rule, max = 256): Rule => value =>
  Array.isArray(value) && value.length <= max && Object.keys(value).length === value.length && value.every(check);
const integer: Rule = value => Number.isSafeInteger(value) && Number(value) >= 0;
const positive: Rule = value => integer(value) && Number(value) > 0;
const flag: Rule = value => typeof value === 'boolean';
const optional = (rule: Rule): Rule => value => value === null || rule(value);
const matches = (pattern: RegExp): Rule => value => typeof value === 'string' && pattern.test(value);
const id = matches(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const safeName = (value: unknown): value is string => typeof value === 'string' && value.length > 0
  && value.length <= 100 && !/(?:bearer|password|passwd|credential|token|secret|api.key|authorization|private.key|internal.reason|hidden.reason|chain.of.thought|(?:^|[^a-z0-9])sk[-_]|gh[pousr]_|github_pat_|-----BEGIN)/i.test(value);
const alias: Rule = value => safeName(value) && /^[\p{L}\p{N} ._()#：・+-]+$/u.test(value);
const code: Rule = value => safeName(value) && /^[a-zA-Z0-9][a-zA-Z0-9_.:+-]{0,95}$/.test(value);
const repository: Rule = value => safeName(value) && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(value);
const reason = optional(one('dispatch_paused disabled occupied parallel_slots pending quota_limited quota_wait capacity capacity_unknown'
  + ' billing_blocked unavailable unknown unmeasured stale contention clock conflict circuit_open observation_mismatch'
  + ' topology auth_error human_recovery approval_required reconciling recovery_required interrupted network_error'
  + ' content_safety copyright_filter unknown_agent_error context_limited machine_overloaded permission_denied'
  + ' stale_observation project_denied launch_denied route_denied machine_capacity journal_pending'));
const route = object({ agentId: id, providerId: id, accountId: optional(id), model: optional(code),
  effort: optional(code), poolIds: list(id, 32) });
const issueFields = { id, number: optional(positive), title: optional(alias), route: optional(route),
  waitReason: reason, retryAt: optional(integer) };
const plainIssue = object(issueFields);
const plannedIssue = object({ ...issueFields, plan: object({ priority: x => x === 1 || x === 2 || x === 3,
  routeSource: one('project issue') }) });
const issue: Rule = value => plainIssue(value) || plannedIssue(value);
const project = object({ id, repositoryId: matches(/^[1-9][0-9]{0,21}$/), repository: optional(repository),
  policyRevision: optional(positive), status: one('enabled paused disabled'),
  gate: one('idle reserved released reconciling'), issues: list(issue) });
const sessionEvent = object({ kind: one('session progress quota complete'), sequence: positive, occurredAt: integer });
const sessionFields = { id, status: one('active resumable invalid unknown'), lastSequence: integer, progressEvents: integer };
const summarySession = object(sessionFields);
const historySession = object({ ...sessionFields, history: optional(list(sessionEvent, historyLimit)) });
const session: Rule = value => summarySession(value) || historySession(value);
const attempt = object({ id, number: positive, status: one('reserved launching running succeeded failed interrupted reconcile_required'),
  stage: one('plan implement repair'), reservation: one('reserved launching active reconciling released'),
  gateConfirmed: flag, route, effectiveRoute: optional(route), session: optional(session), lastSequence: integer, pendingReports: integer });
const observation = { freshness: one('current unmeasured unknown stale unavailable reconciling'),
  observedAt: optional(integer), validUntil: optional(integer) };
const task = object({ id, projectId: id, issueId: id, revision: integer,
  status: one('queued reserved running verifying approval_required publishing review completed quota_wait paused blocked failed reconcile_required'),
  waitReason: reason, stopReason: reason, recovery: one('none reconciling blocked review'), checkpointId: optional(id),
  attempt: optional(attempt), telemetry: object({ ...observation, heartbeatAt: optional(integer) }) });
const account = object({ ...observation, id, alias: optional(alias), providerId: id,
  auth: one('authorized expired denied unknown unavailable'), routes: list(route, 64) });
const agent = object({ ...observation, id, kind: one('codex claude_code antigravity opencode unknown'),
  availability: one('available unavailable unknown') });
const quota = object({ ...observation, id, window: optional(code), status: one('available limited unknown unavailable'),
  remaining: optional(integer), held: integer, resetsAt: optional(integer), retryAt: optional(integer) });
const reviewFields = { taskId: id, checkpointId: optional(id), diff: optional(object({ base: code, head: code, digest: code })),
  verification: one('passed failed blocked unmeasured stale'), approval: one('pending granted rejected revoked stale unmeasured'),
  approvalExpiresAt: optional(integer), draftPrId: optional(id) };
const plainReview = object(reviewFields);
const hash = matches(/^[a-f0-9]{64}$/);
const independentProof = object({
  source: one('synthetic-independent-v1'), verdict: one('accepted rejected'), checkpointId: id,
  base: hash, head: hash, digest: matches(/^sha256:[a-f0-9]{64}$/), verificationId: hash, validUntil: positive,
});
const reviewed = object({ ...reviewFields, independent: independentProof });
const checkedBrief = object({ status: one('verified'), id: one('title link action'), contentHash: hash,
  verificationId: hash, validUntil: positive });
const otherBrief = object({ status: one('not_generated unverified stale') });
const extra = { brief: (value: unknown) => checkedBrief(value) || otherBrief(value),
  disposition: optional(one('held changes_requested')) };
const withBrief = object({ ...reviewFields, ...extra });
const both = object({ ...reviewFields, ...extra, independent: independentProof });
const review: Rule = value => plainReview(value) || reviewed(value) || withBrief(value) || both(value);
const shape = object({ schemaVersion: value => value === 1, source: one('synthetic'), readOnly: flag, generation: id,
  revision: positive, cursor: matches(cursorPattern), observedAt: integer, paused: flag, projects: list(project),
  tasks: list(task), agents: list(agent), quota: list(quota), accounts: list(account), reviews: list(review) });

function assert(ok: unknown): asserts ok {
  if (!ok) throw new Error('invalid_runtime_status');
}

function noDuplicates(ids: string[]) { return ids.length === new Set(ids).size; }

function assertScope(snapshot: RuntimeSnapshot) {
  const { projects, accounts, agents, quota, tasks, reviews, observedAt } = snapshot;
  for (const entries of [projects, accounts, agents, quota, tasks]) assert(noDuplicates(entries.map(item => item.id)));
  assert(noDuplicates(projects.map(item => item.repositoryId)) && noDuplicates(reviews.map(item => item.taskId)));
  const allIssues = projects.flatMap(p => p.issues);
  assert(noDuplicates(allIssues.map(i => i.id)));
  if (snapshot.readOnly) assert(allIssues.every(i => !i.plan) && reviews.every(r => !r.independent && !r.brief && r.disposition === undefined));
  const routes = [...allIssues.map(i => i.route), ...accounts.flatMap(a => a.routes),
    ...tasks.flatMap(t => [t.attempt?.route, t.attempt?.effectiveRoute])];
  for (const r of routes) {
    if (!r) continue;
    assert(agents.some(a => a.id === r.agentId) && noDuplicates(r.poolIds));
    if (r.accountId) assert(accounts.some(a => a.id === r.accountId && a.providerId === r.providerId));
    assert(r.poolIds.every(id => quota.some(q => q.id === id)));
  }
  for (const a of accounts) assert(a.routes.every(r => r.accountId === a.id && r.providerId === a.providerId));
  assert(noDuplicates(tasks.flatMap(t => t.attempt ? [t.attempt.id] : [])));
  for (const t of tasks) {
    assert(projects.some(p => p.id === t.projectId && p.issues.some(i => i.id === t.issueId)));
    assert(t.telemetry.heartbeatAt === null || t.telemetry.heartbeatAt <= observedAt);
    if (t.attempt?.session) assert(t.attempt.lastSequence === t.attempt.session.lastSequence
      && t.attempt.session.progressEvents <= t.attempt.lastSequence);
    const session = t.attempt?.session;
    if (session?.history) {
      const { history, lastSequence, progressEvents } = session;
      const omitted = lastSequence - history.length;
      assert(history.length === Math.min(lastSequence, historyLimit));
      assert(history.every((event, i) => event.sequence === omitted + i + 1
        && event.occurredAt <= observedAt && event.occurredAt <= 8640000000000000
        && (event.kind !== 'complete' || event.sequence === lastSequence)));
      const visibleProgress = history.filter(event => event.kind === 'progress').length;
      assert(visibleProgress <= progressEvents && progressEvents <= visibleProgress + omitted);
      // A native resume inherits its session from the claim and can report
      // progress (or complete) without repeating the session event.
    }
  }
  for (const r of reviews) {
    const boundTask = tasks.find(t => t.id === r.taskId && t.checkpointId === r.checkpointId);
    assert(boundTask);
    if (r.brief?.status === 'verified') {
      const boundProject = projects.find(p => p.id === boundTask.projectId);
      assert(boundProject && sameBriefTarget(boundProject, boundTask, r, observedAt));
    }
    if (r.disposition) assert(r.independent && !r.draftPrId && !r.approvalExpiresAt
      && (r.approval === 'pending' || r.approval === 'unmeasured') && boundTask.status !== 'publishing');
    const independent = r.independent;
    if (independent) {
      assert(independent.checkpointId === r.checkpointId && r.diff && independent.base === r.diff.base
        && independent.head === r.diff.head && independent.digest === r.diff.digest
        && r.verification === (independent.verdict === 'accepted' ? 'passed' : 'failed'));
      if (r.approval === 'granted') assert(independent.verdict === 'accepted' && r.approvalExpiresAt !== null
        && r.approvalExpiresAt <= independent.validUntil);
    }
    if (r.approval === 'granted') assert(r.approvalExpiresAt !== null && r.approvalExpiresAt > observedAt);
  }
  for (const o of [...accounts, ...agents, ...quota, ...tasks.map(t => t.telemetry)]) {
    assert(o.observedAt === null || o.observedAt <= observedAt);
    assert(o.validUntil === null || o.observedAt !== null && o.observedAt < o.validUntil);
    if (o.freshness === 'current') assert(o.observedAt !== null && o.validUntil !== null && observedAt < o.validUntil);
    if (o.freshness === 'stale') assert(o.validUntil !== null && observedAt >= o.validUntil);
  }
}

// No data changes without a committed revision. Only the observation clock
// and expiry of a previously current fact may advance on an unchanged cursor.
function sameRevision(previous: RuntimeSnapshot, next: RuntimeSnapshot) {
  const expected = structuredClone(previous);
  expected.observedAt = next.observedAt;
  for (const o of [...expected.accounts, ...expected.agents, ...expected.quota, ...expected.tasks.map(t => t.telemetry)]) {
    if (['current', 'unknown', 'unmeasured'].includes(o.freshness) && o.validUntil !== null
      && next.observedAt >= o.validUntil) o.freshness = 'stale';
  }
  for (const r of expected.reviews) {
    if (r.brief?.status === 'verified' && next.observedAt >= r.brief.validUntil) r.brief = { status: 'stale' };
    if (r.approval === 'granted' && r.approvalExpiresAt !== null
      && next.observedAt >= r.approvalExpiresAt) r.approval = 'stale';
  }
  return JSON.stringify(expected) === JSON.stringify(next);
}

/** Decode a complete frame, never a patch. Supply now only in synthetic-clock tests. */
export function decodeSnapshot(raw: unknown, previous?: RuntimeSnapshot, now = Date.now()): RuntimeSnapshot {
  assert(shape(raw) && integer(now) && new TextEncoder().encode(JSON.stringify(raw)).length <= maxSnapshotBytes);
  const data = structuredClone(raw) as RuntimeSnapshot;
  const cursor = cursorPattern.exec(data.cursor);
  assert(cursor && cursor[1] === data.generation && Number(cursor[2]) === data.revision && data.observedAt <= now);
  assertScope(data);
  if (previous) {
    assert(previous.generation === data.generation && previous.revision <= data.revision && previous.observedAt <= data.observedAt);
    if (previous.revision === data.revision) assert(sameRevision(previous, data));
  }
  return data;
}
