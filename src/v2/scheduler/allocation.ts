import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp, taskScope } from '../authority.ts';
import { initialLocalInferenceSlots, parseId, type RunSpec, type Task } from '../model.ts';
import type { AuditEvent } from '../ports.ts';
import { fields, token, unique } from '../project-registry/policy.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import type { Hold, Policy, Ticket } from './ports.ts';

export class Held extends Error {
  readonly result: Hold;
  constructor(reason: string, retryAt?: number | null) {
    super(reason);
    this.result = { kind: 'hold', reason, ...(retryAt !== undefined && { retryAt }) };
  }
}

export function ensure(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Held(reason);
}

export function validatePolicy(policy: Policy) {
  fields(policy, 'machineId slots providers repositories quota');
  parseId(policy.machineId);
  ensure(isTimestamp(policy.slots) && policy.slots > 0 && policy.providers.length && policy.repositories.length
    && unique(policy.providers.map(p => p.id)) && unique(policy.repositories.map(r => r.id))
    && unique(policy.repositories.map(r => r.projectId)), 'scheduler_policy');
  for (const provider of policy.providers) {
    fields(provider, 'id slots');
    parseId(provider.id);
    ensure(isTimestamp(provider.slots) && provider.slots > 0, 'provider_slots');
  }
  for (const repo of policy.repositories) {
    fields(repo, 'id projectId ownerEpoch');
    parseId(repo.projectId);
    ensure(typeof repo.id === 'string' && /^[1-9][0-9]*$/.test(repo.id) && token(repo.ownerEpoch), 'repository');
  }
}

export function validAudit(audit: AuditEvent) {
  fields(audit, 'requestId actorId reason eventAt observedAt');
  parseId(audit.requestId);
  ensure(typeof audit.actorId === 'string' && audit.actorId.trim() && typeof audit.reason === 'string'
    && audit.reason.trim() && isTimestamp(audit.eventAt) && isTimestamp(audit.observedAt)
    && audit.eventAt <= audit.observedAt, 'audit');
}

export function initial(task: Task | undefined, spec: RunSpec) {
  ensure(task && spec.intent.kind === 'fresh' && spec.stage !== 'repair'
    && equal(spec.scope, taskScope(task)) && isTimestamp(task.repairBudget) && isTimestamp(task.generation)
    && task.generation > 0 && isTimestamp(task.revision)
    && equal(task, { id: spec.scope.taskId, projectId: spec.scope.projectId, issueId: spec.scope.issueId,
      policyRevision: spec.scope.policyRevision, revision: task.revision, generation: task.generation,
      status: 'queued', attemptId: null, attemptCount: 0, checkpointId: null, sessionId: null,
      draftPrId: null, publication: null, lastOutcome: null, repairBudget: task.repairBudget, repairsUsed: 0 }),
  'initial_task');
  return task;
}

export function slots(db: DatabaseSync, policy: Policy, spec: RunSpec, repo: string, worker: string) {
  const provider = policy.providers.find(p => p.id === spec.route.providerId);
  ensure(provider, 'provider');
  const counts = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(provider=?),0) AS used,
    COALESCE(SUM(local),0) AS local, COALESCE(MAX(repo=? OR issue=? OR worker=? OR worktree=?),0) AS busy
    FROM dispatches WHERE active=1`).get(provider.id, repo, spec.scope.issueId, worker, spec.worktree.identity)!;
  ensure(!counts.busy, 'occupied');
  ensure(Number(counts.total) < policy.slots && Number(counts.used) < provider.slots, 'parallel_slots');
  if (spec.route.backend.kind === 'local') ensure(Number(counts.local) < initialLocalInferenceSlots, 'machine_capacity');
}

export function record(db: DatabaseSync, intent: LaunchIntent, spec: RunSpec, cause: string, evidence: string | null) {
  db.prepare(`INSERT INTO dispatches(repo,issue,worktree,worker,provider,local,attempt,reservation,fence,intent,cause,evidence,active)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)`).run(intent.repositoryId, spec.scope.issueId, intent.worktree.identity,
    intent.workerId, spec.route.providerId, Number(spec.route.backend.kind === 'local'), intent.attemptId,
    intent.reservationId, intent.fence, JSON.stringify(intent), cause, evidence);
}

export function installed(db: DatabaseSync, intent: LaunchIntent, live = true) {
  const row = db.prepare('SELECT intent,active FROM dispatches WHERE attempt=?').get(intent.attemptId);
  ensure(row && equal(JSON.parse(String(row.intent)), intent) && (!live || row.active === 1), 'dispatch_binding');
  return row.active === 1;
}

// Durable last-success ordering across ticks and restarts. Stable input order
// within each repo and priority; failures never spend the next turn.
export function order(db: DatabaseSync, tickets: readonly Ticket[], repository: (spec: RunSpec) => string) {
  const last = new Map(db.prepare('SELECT repo, MAX(seq) AS last FROM dispatches GROUP BY repo')
    .all().map(row => [String(row.repo), Number(row.last)]));
  const depth = new Map<string, number>();
  return tickets.map((ticket, index) => {
    const repo = repository(ticket.spec);
    const key = JSON.stringify([ticket.priority, repo]);
    const round = depth.get(key) ?? 0;
    depth.set(key, round + 1);
    return { ticket, index, round, served: last.get(repo) ?? 0 };
  }).sort((a, b) => a.ticket.priority - b.ticket.priority || a.round - b.round
    || a.served - b.served || a.index - b.index);
}

export function project(db: DatabaseSync) {
  const settings = db.prepare('SELECT paused FROM scheduler WHERE id=1').get();
  ensure(settings, 'scheduler_missing');
  const activeJobs = db.prepare(`SELECT d.intent,a.confirmed,c.payload FROM dispatches d
    JOIN attempts a ON a.id=d.attempt JOIN changes c ON c.id=a.head WHERE d.active=1 ORDER BY d.seq`)
    .all().map(row => {
      const intent = JSON.parse(String(row.intent)) as LaunchIntent;
      const { reservation, evidenceConflict } = JSON.parse(String(row.payload)).value.execution;
      return { intent, state: String(reservation.status), conflict: !!evidenceConflict, confirmed: !!row.confirmed };
    });
  const repositories = db.prepare('SELECT repo,status,state FROM repositories JOIN ownership USING(repo) ORDER BY repo')
    .all().map(row => ({ id: String(row.repo), status: String(row.status), review: !!JSON.parse(String(row.state)).reviewRequired }));
  return { paused: !!settings.paused, status: activeJobs.length ? 'active' as const : 'idle' as const, activeJobs, repositories };
}

export function currentControls(db: DatabaseSync, repo: string) {
  const flags = db.prepare('SELECT paused, status FROM scheduler CROSS JOIN repositories WHERE repo=?').get(repo);
  ensure(flags?.paused === 0 && flags.status === 'enabled', 'dispatch_paused');
}
