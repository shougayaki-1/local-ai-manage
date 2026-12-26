import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../ports.ts';
import type { Execution } from '../lifecycle.ts';
import type { Ownership } from '../execution-ownership/gate.ts';
import { retainedWarnings } from '../scheduler/authority.ts';
import type { Policy } from '../scheduler/ports.ts';
import type { Position } from '../scheduler/checkpoint.ts';
import type { Window } from '../quota-manager/window.ts';
import { operationFixture } from '../sqlite/database.ts';
import { briefStatus, boundDecision } from './synthetic-brief.ts';
import { sameBriefTarget } from './brief-catalog.ts';
import { matchingRecord } from './synthetic-review.ts';
import type { SavedReview } from './fixture-ledger.ts';
import { acceptedSeal } from '../session-recovery/evidence.ts';
import { check, observation, refresh, routeView, time, type Catalog } from './catalog.ts';
import { historyLimit, type SessionEvent } from './contract.ts';
import { decodeSnapshot, maxSnapshotBytes } from './decode.ts';
import type {
  AccountStatus, AgentStatus, Observation, ProjectStatus, QuotaStatus, ReviewStatus, RouteStatus, RuntimeSnapshot, TaskStatus,
} from './contract.ts';

export type Scope = Readonly<{ projects: readonly string[]; accounts: readonly string[] }>;
function gate(owner: Ownership): ProjectStatus['gate'] {
  return owner.reviewRequired || owner.handoff ? 'reconciling' : owner.run?.phase ?? 'idle';
}

function quotaView(db: DatabaseSync, policy: Policy, routes: RouteStatus[], now: number) {
  const pools = policy.quota?.pools.filter(p => routes.some(r => r.poolIds.includes(p.id))) ?? [];
  // The physical window is not the whole admission decision: late warnings
  // are quarantined separately from the ordinary measurement/reset policy.
  const limitedPools = new Set<string>();
  const budgets = new Set(db.prepare("SELECT DISTINCT budget FROM holds WHERE state!='unused' AND stop='billing_blocked'")
    .all().map(row => String(row.budget)));
  for (const warning of retainedWarnings(db)) {
    if (warning.kind === 'billing_blocked') budgets.add(warning.budget);
    else limitedPools.add(warning.poolId);
  }
  const billing = new Set<string>(policy.quota?.budgets.filter(b =>
    budgets.has(JSON.stringify([b.providerId, b.billingScope]))).flatMap(b => b.accountIds));
  const quota = pools.map((pool): QuotaStatus => {
    const state: Window = JSON.parse(String(db.prepare('SELECT gate FROM windows WHERE pool=?').get(pool.id)?.gate));
    const sample = state.sample;
    const signal = sample?.observation;
    const counts = db.prepare(`SELECT COALESCE(SUM(state='held'),0) AS held,
      COALESCE(SUM(state='used' AND settled>=?),0) AS used FROM units JOIN holds USING(reservation) WHERE pool=?`)
      .get(signal?.observedAt ?? 0, pool.id)!;
    const measured = observation(now, signal ?? null);
    const held = Number(counts.held);
    const blocked = limitedPools.has(pool.id);
    // Sharing a physical pool need not mean sharing a billing budget. Only
    // mark a pool wholly unavailable if ALL visible consumers are fenced.
    const frozen = routes.filter(r => r.poolIds.includes(pool.id)).every(r => r.accountId && billing.has(r.accountId));
    if (blocked || frozen) return { ...measured, id: pool.id, window: pool.window, remaining: null, held,
      status: blocked ? 'limited' : 'unavailable', freshness: 'reconciling', resetsAt: null, retryAt: null };
    const conflict = state.conflict !== null;
    const unavailable = signal?.status === 'unavailable' || pool.status !== 'verified';
    const limited = Boolean(state.limit) || signal?.status === 'limited';
    const remaining = !sample || state.statusOnly || sample.remaining === null || conflict || unavailable || limited
      ? null : Math.max(0, sample.remaining - held - Number(counts.used));
    const freshness = conflict ? 'reconciling' : unavailable ? 'unavailable'
      : measured.freshness === 'current' && signal?.status === 'unknown' ? 'unknown'
        : measured.freshness === 'current' && signal?.status === 'available' && remaining === null ? 'unmeasured'
          : measured.freshness;
    return { ...measured, freshness, id: pool.id, window: pool.window, remaining, held,
      status: conflict ? 'unknown' : unavailable ? 'unavailable' : limited || remaining === 0 ? 'limited'
        : remaining === null ? 'unknown' : 'available',
      resetsAt: signal?.status === 'limited' ? signal.resetsAt : null, retryAt: state.limit?.retryAt ?? null };
  });
  return { quota, billing };
}

// The execution store keeps stream *lengths* on a compact immutable change.
// Read only the current attempt's last command and session/progress projection,
// never load or expose the worker text or the entire journal. Task-only writes
// and late attempt evidence can legitimately have different heads.
export function executionSummary(db: DatabaseSync, row: Record<string, unknown>) {
  const task: Execution = JSON.parse(String(row.payload)).value.execution;
  const attempt: Execution = JSON.parse(String(row.evidence)).value.execution;
  check(attempt.attempt.id === task.attempt.id && attempt.task.id === task.task.id);
  const id = attempt.attempt.id;
  const count = Number(attempt.journal?.commands ?? 0);
  const last = count ? db.prepare("SELECT item FROM journal WHERE attempt=? AND stream='commands' AND position=?")
    .get(id, count - 1) : null;
  check(!count || last);
  const e: Execution = { ...attempt, task: task.task, events: undefined, launchReports: undefined, exitReports: undefined,
    journal: attempt.journal && { ...attempt.journal, commands: last ? [JSON.parse(String(last.item))] : [] } };
  return e;
}

// The private journal stays in SQLite. Only a bounded suffix of typed headers
// can leave the reader; disputed evidence is not an ordered event stream.
export function sessionHistory(db: DatabaseSync, e: Execution): SessionEvent[] | null {
  const { task, attempt } = e;
  if (e.evidenceConflict || !attempt.sessionId) return null;
  check(attempt.spec.scope.taskId === task.id && attempt.spec.scope.issueId === task.issueId
    && attempt.spec.scope.projectId === task.projectId && attempt.sessionId === task.sessionId);
  if (attempt.spec.intent.kind === 'native_resume') check(attempt.spec.intent.sessionId === attempt.sessionId);
  const rows = db.prepare(`SELECT position, json_extract(item,'$.kind') AS kind,
    json_extract(item,'$.sequence') AS sequence, json_extract(item,'$.occurredAt') AS occurredAt,
    (json_type(item,'$.version')='integer' AND json_extract(item,'$.version')=1
      AND json_type(item,'$.sequence')='integer' AND json_type(item,'$.occurredAt')='integer'
      AND json_extract(item,'$.attemptId')=?
      AND (json_extract(item,'$.kind')!='session' OR
        (json_extract(item,'$.session.id')=? AND json_extract(item,'$.session.taskId')=?))) AS bound
    FROM journal WHERE attempt=? AND stream='events' ORDER BY position DESC LIMIT ?`)
    .all(attempt.id, attempt.sessionId, task.id, attempt.id, historyLimit);
  check(rows.length === Math.min(historyLimit, attempt.lastSequence));
  return rows.reverse().map((row, index) => {
    const { kind, sequence, occurredAt } = row;
    check(row.bound === 1 && typeof sequence === 'number' && sequence === Number(row.position) + 1
      && sequence === attempt.lastSequence - rows.length + index + 1
      && typeof occurredAt === 'number' && (kind === 'session' || kind === 'progress' || kind === 'quota' || kind === 'complete'));
    return { kind, sequence, occurredAt };
  });
}

function taskView(db: DatabaseSync, e: Execution, row: Record<string, unknown>, interactive: boolean): TaskStatus {
  const { task, attempt, reservation } = e;
  const { id, projectId, issueId, status, checkpointId } = task;
  const confirmed = row.confirmed === 1;
  // Conflict reports are retained after the accepted prefix for audit. Their
  // duplicate cursors cannot contribute to progress or replace the session.
  const session = db.prepare(`SELECT json_extract(item,'$.session.id') AS id,
    json_extract(item,'$.session.status') AS status FROM journal WHERE attempt=? AND stream='events'
    AND position<? AND json_extract(item,'$.kind')='session' ORDER BY position DESC LIMIT 1`)
    .get(attempt.id, attempt.lastSequence);
  const progress = db.prepare(`SELECT COUNT(*) AS total FROM journal WHERE attempt=? AND stream='events'
    AND position<? AND json_extract(item,'$.kind')='progress'`).get(attempt.id, attempt.lastSequence)!;
  // A handoff retains the old Task session for recovery, but that ID never
  // identifies the replacement Attempt. Only a native resume can inherit it.
  const intent = attempt.spec.intent;
  const sessionId = attempt.sessionId ?? (intent.kind === 'native_resume' && intent.sessionId === task.sessionId
    ? task.sessionId : null);
  // In the operations fixture, mandatory post-exit work runs automatically
  // through Gate confirmation, Inbox processing, ACK and dispatch settlement.
  // A transient blocked row during that interval is not a human decision.
  const settling = interactive && row.active && (e.exitEvidence || confirmed || reservation.status === 'released');
  const recovery = settling && !e.evidenceConflict ? 'reconciling' : e.evidenceConflict || row.blocked ? 'review'
    : reservation.status === 'reconciling' || status === 'reconcile_required' || row.active && e.exitEvidence && !confirmed
      ? 'reconciling' : status === 'blocked' ? 'blocked' : 'none';
  const outcome = attempt.completion?.outcome;
  const reason = outcome?.kind === 'failed' ? outcome.error.kind
    : outcome?.kind === 'interrupted' || outcome?.kind === 'unknown' ? outcome.kind : null;
  const waitReason = status === 'quota_wait' ? 'quota_wait' : status === 'approval_required' ? 'approval_required'
    : recovery === 'reconciling' || recovery === 'review' ? 'reconciling' : null;
  return { id, projectId, issueId, status, checkpointId, revision: Number(row.revision), waitReason, stopReason: reason,
    recovery, telemetry: { ...unmeasured, heartbeatAt: null },
    attempt: { id: attempt.id, number: attempt.number, status: attempt.status, stage: attempt.spec.stage,
      reservation: reservation.status, gateConfirmed: confirmed, lastSequence: attempt.lastSequence,
      route: routeView(attempt.spec.route), effectiveRoute: attempt.effectiveRoute ? routeView(attempt.effectiveRoute) : null,
      pendingReports: Number(row.pending), session: !sessionId ? null : {
        history: sessionHistory(db, e), id: sessionId, status: session?.id === sessionId && reservation.status === 'active'
          ? session.status as 'active' | 'resumable' | 'invalid' : 'unknown',
        lastSequence: attempt.lastSequence, progressEvents: Number(progress.total),
      } } };
}

function reviewView(e: Execution, saved: SavedReview | null, now: number): ReviewStatus | null {
  const seal = acceptedSeal(e);
  if (!e.task.checkpointId && !e.task.draftPrId) return null;
  const fact = saved?.verification ?? e.repairVerification;
  const diff = seal?.diff ?? e.task.publication?.diff;
  const exact = fact && fact.checkpointId === e.task.checkpointId && fact.diff.digest === diff?.digest
    && fact.diff.base === diff.base && fact.diff.head === diff.head;
  const record = saved && exact && seal && matchingRecord(e.attempt.spec, seal, saved.verification, saved.independent);
  const grant = saved?.approval;
  const expires = grant?.status === 'granted' ? grant.expiresAt : null;
  const decision = !exact ? 'stale' : expires !== null && expires <= now ? 'stale'
    : grant?.status ?? 'pending';
  return { taskId: e.task.id, checkpointId: e.task.checkpointId, ...(record && { independent: record }),
    diff: diff ? { base: diff.base, head: diff.head, digest: diff.digest } : null,
    verification: !fact ? 'unmeasured' : exact ? fact.verdict : 'stale',
    approval: !saved || fact?.verdict !== 'passed' ? 'unmeasured' : decision,
    approvalExpiresAt: expires, draftPrId: e.task.draftPrId };
}

const unmeasured: Observation = { observedAt: null, validUntil: null, freshness: 'unmeasured' };

// Every SELECT uses the caller's single SQLite snapshot. Metadata and
// evidence below are themselves committed in that same WAL, never live ports.
export function projectStatus(db: DatabaseSync, policy: Policy, stamp: Position, scope: Scope, clock: Clock) {
  const settings = db.prepare('SELECT paused,high,COALESCE((SELECT high FROM control),0) AS quotaHigh FROM scheduler').get()!;
  const interactive = operationFixture(db);
  const latest = interactive && db.prepare('SELECT * FROM route_facts ORDER BY id DESC LIMIT 1').get();
  const metadata = latest || db.prepare('SELECT * FROM display_catalog WHERE id=1').get();
  const reviewHigh = interactive ? Number(db.prepare('SELECT MAX(high) AS n FROM review_facts').get()?.n ?? 0) : 0;
  const catalog: Catalog = metadata ? JSON.parse(String(metadata.payload)) : { projects: [], accounts: [], agents: [], backlog: [] };
  const projects: ProjectStatus[] = [];
  const tasks: TaskStatus[] = [];
  const reviews: ReviewStatus[] = [];
  const routes: RouteStatus[] = [];
  const occupied = new Map<string, 'occupied' | 'reconciling'>();
  const allowed = policy.repositories.filter(p => scope.projects.includes(p.projectId));
  check(allowed.length && allowed.length === scope.projects.length, 'display_forbidden');
  const committed = db.prepare(`SELECT t.revision,c.payload,x.payload AS evidence,a.confirmed,a.blocked,d.active,
    (SELECT COUNT(*) FROM deliveries y WHERE y.attempt=a.id AND NOT ack) AS pending FROM tasks t JOIN changes c ON c.id=t.head JOIN attempts a ON a.task=t.id
    AND a.id=json_extract(c.payload,'$.value.execution.attempt.id') JOIN changes x ON x.id=a.head
    JOIN dispatches d ON d.attempt=a.id WHERE d.repo=? ORDER BY d.seq LIMIT 257`);
  const batches = allowed.map(({ projectId, id }) => {
    const repo = db.prepare('SELECT status,state FROM repositories JOIN ownership USING(repo) WHERE repo=?').get(id)!;
    const rows = committed.all(id);
    const waiting = catalog.backlog.filter(task => task.projectId === projectId
      && !db.prepare('SELECT 1 FROM tasks WHERE id=?').get(task.id));
    return { projectId, id, repo, committed: rows, waiting };
  });
  // The observation clock is sampled after async acquisition (outside this
  // function) and pinning and reading a complete, coherent database snapshot.
  const now = time(clock.now());
  check(Math.max(reviewHigh, Number(settings.high), Number(settings.quotaHigh), Number(metadata?.high ?? 0)) <= now, 'display_time');
  for (const { id, projectId, repo, committed, waiting } of batches) {
    const owner = JSON.parse(String(repo.state)) as Ownership;
    const info = catalog.projects.find(item => item.id === projectId);
    const item: ProjectStatus = { id: projectId, repositoryId: id, repository: info?.repository ?? null,
      policyRevision: info?.policyRevision ?? null, status: repo.status as ProjectStatus['status'],
      gate: gate(owner), issues: info?.issues ?? [] };
    projects.push(item);
    // A released *launch permit* still owns the repo. Only a cleared run
    // and completed dispatch settlement remove the occupancy constraint.
    if (owner.reviewRequired || owner.handoff) occupied.set(projectId, 'reconciling');
    else if (owner.run) occupied.set(projectId, 'occupied');
    check(tasks.length + committed.length + waiting.length <= 256, 'display_limit');
    for (const row of committed) {
      const execution = executionSummary(db, row);
      const task = taskView(db, execution, row, interactive);
      check(task.projectId === projectId && task.attempt);
      if (row.active === 1) {
        const unresolved = execution.attempt.completion || execution.exitEvidence || task.recovery !== 'none'
          || task.attempt.reservation === 'released' || occupied.get(projectId) === 'reconciling';
        occupied.set(projectId, unresolved ? 'reconciling' : 'occupied');
      }
      if (!item.issues.some(i => i.id === task.issueId)) item.issues.push({
        id: task.issueId, number: null, title: null, route: null, waitReason: null, retryAt: null,
      });
      tasks.push(task);
      routes.push(task.attempt.route);
      if (task.attempt.effectiveRoute) routes.push(task.attempt.effectiveRoute);
      const recorded = interactive && db.prepare('SELECT payload FROM review_facts WHERE attempt=? ORDER BY id DESC LIMIT 1')
        .get(execution.attempt.id);
      const saved: SavedReview | null = recorded ? JSON.parse(String(recorded.payload)) : null;
      const review = reviewView(execution, saved, now);
      if (review && interactive) {
        const artifact = db.prepare('SELECT payload FROM review_assets WHERE attempt=?').get(execution.attempt.id);
        const seal = acceptedSeal(execution);
        const subject = saved && seal && { repositoryId: id, spec: execution.attempt.spec, seal,
          verification: saved.verification, independent: saved.independent,
          artifact: artifact ? JSON.parse(String(artifact.payload)) : null };
        review.brief = subject ? briefStatus(subject, saved?.brief, now)
          : { status: saved?.brief ? 'stale' : 'not_generated' };
        if (review.brief.status === 'verified' && !sameBriefTarget(item, task, review, now)) {
          review.brief = { status: 'stale' };
        }
        if (saved?.disposition) check(subject && !saved.approval && boundDecision(subject, saved.disposition, now), 'stale');
        review.disposition = saved?.disposition?.state ?? null;
      }
      if (review) reviews.push(review);
    }
    for (const queued of waiting) {
      check(item.issues.some(i => i.id === queued.issueId));
      tasks.push({ ...queued, status: 'queued', waitReason: null, attempt: null, recovery: 'none', stopReason: null,
        checkpointId: null, telemetry: { ...unmeasured, heartbeatAt: null } });
    }
    for (const issue of item.issues) if (issue.route) routes.push(issue.route);
  }
  const accounts: AccountStatus[] = [];
  const agents: AgentStatus[] = [];
  for (const route of routes) {
    if (!agents.some(a => a.id === route.agentId)) {
      const agent = catalog.agents.find(a => a.id === route.agentId);
      agents.push(agent ? refresh(agent, now)
        : { id: route.agentId, kind: 'unknown', availability: 'unknown', ...unmeasured });
    }
    if (route.accountId) {
      check(scope.accounts.includes(route.accountId), 'display_forbidden');
      const prior = accounts.find(a => a.id === route.accountId);
      const account = catalog.accounts.find(a => a.id === route.accountId);
      if (!prior) accounts.push(account ? { ...refresh(account, now), routes: [route] }
        : { id: route.accountId, alias: null, auth: 'unknown', providerId: route.providerId, routes: [route], ...unmeasured });
      else if (!prior.routes.some(r => JSON.stringify(r) === JSON.stringify(route))) prior.routes.push(route);
    }
  }
  const { quota, billing } = quotaView(db, policy, routes, now);
  // A fixture proposal is not an attempt and gives no authority. Describe
  // only a *current*, provable constraint, not a historical dispatch verdict.
  for (const task of tasks) {
    if (task.attempt) continue;
    const project = projects.find(p => p.id === task.projectId)!;
    const issue = project.issues.find(i => i.id === task.issueId)!;
    const account = accounts.find(a => a.id === issue.route?.accountId);
    const blocked = quota.find(q => issue.route?.poolIds.includes(q.id) && q.status === 'limited');
    const reason = settings.paused || project.status !== 'enabled' ? 'dispatch_paused'
      : account?.auth === 'expired' || account?.auth === 'denied' ? 'auth_error'
      : occupied.get(project.id) ?? (account && billing.has(account.id) ? 'billing_blocked' : blocked ? 'quota_wait' : null);
    task.waitReason = issue.waitReason = reason;
    issue.retryAt = reason === 'quota_wait' ? blocked?.retryAt ?? null : null;
  }
  const frame: RuntimeSnapshot = { schemaVersion: 1, source: 'synthetic', readOnly: !interactive,
    generation: stamp.generation, revision: stamp.revision, cursor: [stamp.generation, stamp.revision, stamp.root].join(':'),
    observedAt: now, paused: Boolean(settings.paused), projects, tasks, reviews, accounts, agents, quota };
  return decodeSnapshot(boundHistory(frame), undefined, now);
}

// History is supplemental. Use stable upper bounds for fields whose rendered
// length changes on expiry without a new revision. A cursor must never alternate
// between a summary and an expanded frame just because an observation aged.
export function boundHistory(frame: RuntimeSnapshot): RuntimeSnapshot {
  const upper = JSON.stringify(frame, (key, value) => {
    if (key === 'observedAt') return Number.MAX_SAFE_INTEGER;
    if (key === 'freshness' || key === 'approval') return 'x'.repeat(12);
    if (key === 'brief') return 'x'.repeat(320);
    return value;
  });
  if (Buffer.byteLength(upper) > maxSnapshotBytes) {
    for (const task of frame.tasks) if (task.attempt?.session) delete task.attempt.session.history;
  }
  return frame;
}

// Different schema and different SQL. Never construct an external payload
// by removing private properties from the authenticated response.
export type PublicStatus = { version: 1; status: 'reconciling' | 'paused' | 'running' | 'idle' };
export function publicStatus(db: DatabaseSync): PublicStatus {
  const summary = db.prepare(`SELECT paused, EXISTS(SELECT 1 FROM dispatches WHERE active) AS busy,
    (EXISTS(SELECT 1 FROM attempts a JOIN changes c ON c.id=a.head WHERE a.blocked
      OR json_extract(c.payload, '$.value.execution.reservation.status')='reconciling')
      OR EXISTS(SELECT 1 FROM ownership WHERE json_extract(state,'$.reviewRequired'))) AS blocked FROM scheduler WHERE id=1`).get()!;
  return { version: 1, status: summary.blocked ? 'reconciling' : summary.paused ? 'paused' : summary.busy ? 'running' : 'idle' };
}
