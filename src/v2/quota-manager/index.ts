import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { isTimestamp, sameRoute } from '../authority.ts';
import { assertExecutionUpdate } from '../execution-store-invariants.ts';
import type { QuotaObservation } from '../model.ts';
import type { AttemptRelease, Clock } from '../ports.ts';
import { blocked, preparation, requireQuota, validatePolicy, validatePreparation, validateSample } from './contract.ts';
import type { Blocked, BlockReason, QuotaFacts, QuotaPolicy, QuotaPreparation, QuotaRequest, QuotaSample } from './contract.ts';
import type { SchedulerDatabase } from '../sqlite/database.ts';
import { Ledger } from './database.ts';
import { emptyWindow, ingest, restrict, windowBlock } from './window.ts';
import type { Reading, Window } from './window.ts';

export type { Blocked, BlockReason, QuotaFacts, QuotaPolicy, QuotaPreparation, QuotaRequest, QuotaSample };

type Prepared = { kind: 'prepared'; replay: boolean };
type Granted<K extends 'reserved' | 'authorized' | 'projected'> = { kind: K; facts: QuotaFacts };
type Decision = Blocked | Granted<'projected'> | Prepared | Granted<'reserved'> | Granted<'authorized'>;

function gate(db: DatabaseSync, poolId: string): Window {
  return JSON.parse(String(db.prepare('SELECT gate FROM windows WHERE pool=?').get(poolId)?.gate));
}

function save(db: DatabaseSync, poolId: string, window: Window) {
  requireQuota(db.prepare('UPDATE windows SET gate=? WHERE pool=?').run(JSON.stringify(window), poolId).changes === 1);
}

function clockAt(db: DatabaseSync, clock: Clock) {
  const at = clock.now();
  if (!isTimestamp(at)) return null;
  return db.prepare('UPDATE control SET high=? WHERE id=1 AND high<=?').run(at, at).changes === 1 ? at : null;
}

function configuration(db: DatabaseSync): QuotaPolicy {
  const row = db.prepare('SELECT policy FROM control WHERE id=1').get();
  requireQuota(row, 'quota_not_configured');
  return JSON.parse(String(row.policy));
}

function snapshot<T>(input: T) {
  const copy: T = JSON.parse(JSON.stringify(input));
  requireQuota(isDeepStrictEqual(input, copy), 'non_canonical_quota_data');
  return copy;
}

// A conflicting replay cannot masquerade as an idempotent refund or silently
// discard a different terminal quota signal. Retain no Agent payload here.
function fingerprint(execution: AttemptRelease['execution']) {
  const canonical = JSON.stringify(execution, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  return createHash('sha256').update(canonical).digest('hex');
}

function record(db: DatabaseSync, policy: QuotaPolicy, sample: QuotaSample, now: number, reading: Reading) {
  const o = sample.observation;
  const pool = policy.pools.find(p => p.id === o.poolId);
  requireQuota(pool, 'quota_topology');
  const window = gate(db, pool.id);
  requireQuota(isTimestamp(o.topologyRevision), 'quota_sample');
  if (pool.revision !== o.topologyRevision) {
    // An obsolete topology is not evidence for the current mapping. A later
    // revision is not silently adopted during an admission or settlement.
    if (o.topologyRevision > pool.revision) {
      window.conflict = Number.MAX_SAFE_INTEGER;
      save(db, pool.id, window);
    }
    return false;
  }
  const changed = ingest(window, pool, sample, now, reading);
  save(db, pool.id, window);
  return changed;
}

function project(db: DatabaseSync, policy: QuotaPolicy, observation: QuotaObservation, now: number) {
  return record(db, policy, { observation, remaining: null, source: 'official' }, now, 'status');
}

function align(db: DatabaseSync, policy: QuotaPolicy, pre: QuotaPreparation, expected: readonly QuotaObservation[], now: number) {
  const { route } = pre.spec;
  const { backend } = route;
  if (backend.kind !== 'remote' || !policy.routes.some(r => sameRoute(r.route, route))
    || !policy.budgets.some(b => b.billingScope === pre.billingScope && b.providerId === route.providerId
      && b.accountIds.includes(backend.profile.accountId))) return false;
  for (const o of expected) {
    if (backend.quotaPoolIds.includes(o.poolId)) project(db, policy, o, now);
  }
  return expected.length === backend.quotaPoolIds.length && backend.quotaPoolIds.every(id => {
    const observed = expected.find(o => o.poolId === id);
    return observed && isDeepStrictEqual(observed, gate(db, id).sample?.observation);
  });
}

function assess(db: DatabaseSync, policy: QuotaPolicy, pre: QuotaPreparation, held: boolean, now: number) {
  const { route, expiresAt } = pre.spec;
  if (now >= expiresAt) return blocked('expired');
  const { backend } = route;
  const configured = policy.routes.find(item => sameRoute(item.route, route));
  if (!configured || backend.kind !== 'remote') return blocked('topology');
  const billing = policy.budgets.find(b => b.providerId === route.providerId
    && b.billingScope === pre.billingScope && b.accountIds.includes(backend.profile.accountId));
  if (!billing || backend.spend === 'explicit_budget' && !billing.extraSpendAuthorized) return blocked('spend');
  const budget = JSON.stringify([route.providerId, billing.billingScope]);
  const costs = db.prepare(`SELECT COALESCE(SUM(cost),0) AS committed,
    MAX(stop='billing_blocked') AS frozen FROM holds WHERE budget=? AND state!='unused'`).get(budget);
  const cost = configured.maxCostMicros;
  // A started run permanently consumes its entire authorized upper bound. A new
  // pool measurement cannot authorize credit, zero a budget or erase older uses.
  const remaining = billing.capMicros - billing.spentMicros;
  if (costs?.frozen || remaining < (held ? 0 : cost) || remaining - (held ? 0 : cost) < Number(costs?.committed)) {
    return blocked('spend');
  }
  const pools = policy.pools.filter(pool => backend.quotaPoolIds.includes(pool.id));
  if (pools.length !== backend.quotaPoolIds.length || pools.some(p => p.status !== 'verified')) return blocked('topology');
  const observations: QuotaObservation[] = [];
  const blocks: Blocked[] = [];
  for (const pool of pools) {
    const window = gate(db, pool.id);
    const sample = window.sample;
    // Never credit a live hold, even after expiry. A confirmed use counts until
    // this particular window has been measured *after* its settlement.
    const counts = db.prepare(`SELECT COUNT(*) AS used FROM units JOIN holds USING(reservation)
        WHERE pool=? AND (state='held' OR state='used' AND settled>=?)`)
      .get(pool.id, sample?.observation.observedAt ?? 0);
    const deny = windowBlock(window, now, Number(counts?.used) + (held ? 0 : 1));
    if (deny) blocks.push(deny);
    if (sample) observations.push(sample.observation);
  }
  const stop = blocks.find(b => b.reason !== 'quota_limited');
  if (stop) return stop;
  if (blocks.length) return blocked('quota_limited', Math.max(...blocks.map(b => b.retryAt ?? 0)));
  const facts: QuotaFacts = {
    pools, observations, spendAuthorized: true, extraSpendAuthorized: backend.spend === 'explicit_budget',
  };
  return { kind: 'ok' as const, facts, budget, cost };
}

/** Quota admission only. No result grants an OS launch or authorizes a Task retry. */
export class QuotaManager {
  readonly #ledger: Ledger;
  readonly #clock: Clock;

  constructor(path: string | SchedulerDatabase, clock: Clock) {
    this.#ledger = new Ledger(path);
    this.#clock = clock;
  }

  close() { this.#ledger.db.close(); }

  /** Bootstrap a trusted topology once. Opening a second client cannot rotate the ledger. */
  configure(input: QuotaPolicy) {
    const policy = snapshot(input);
    validatePolicy(policy);
    this.#ledger.write(db => {
      if (db.prepare('SELECT id FROM control').get()) {
        requireQuota(isDeepStrictEqual(configuration(db), policy), 'quota_policy_changed');
        return;
      }
      const now = this.#clock.now();
      requireQuota(isTimestamp(now), 'quota_clock');
      db.prepare('INSERT INTO control VALUES(1,?,?)').run(JSON.stringify(policy), now);
      for (const pool of policy.pools) {
        db.prepare('INSERT INTO windows VALUES(?,?)').run(pool.id, JSON.stringify(emptyWindow()));
      }
    });
  }

  observe(input: QuotaSample) {
    const sample = snapshot(input);
    if (this.#ledger.integrated) validateSample(sample);
    const result = this.#ledger.write(db => {
      const now = clockAt(db, this.#clock);
      if (now !== null) return record(db, configuration(db), sample, now, 'measured');
      const high = Number(db.prepare('SELECT high FROM control').get()?.high);
      // Even "available" may be a lower balance than the old reading.
      // Retain the sequence and any count, never spend it on a skewed clock.
      record(db, configuration(db), sample, high, 'skew');
      return null;
    });
    requireQuota(result !== null, 'quota_clock');
    return result;
  }

  /** Forward normalized runtime evidence as soon as received, not only at successful exit. */
  report(input: QuotaObservation) {
    const observation = snapshot(input);
    const result = this.#ledger.write(db => {
      const now = clockAt(db, this.#clock);
      if (now !== null) return project(db, configuration(db), observation, now);
      // Persist negative evidence before reporting standalone clock failure.
      // Status-only observations cannot grant units or reset a restriction.
      const changed = project(db, configuration(db), observation, Number(db.prepare('SELECT high FROM control').get()?.high));
      return this.#ledger.integrated ? changed : null;
    });
    requireQuota(result !== null, 'quota_clock');
    return result;
  }

  /** Reconcile against durable Domain/Gate state, never by simply expiring this list. */
  pending(): { preparation: QuotaPreparation; gateRunId: string | null }[] {
    return this.#ledger.write(db => db.prepare("SELECT binding,run FROM holds WHERE state='held' ORDER BY rowid")
      .all().map(row => ({ preparation: JSON.parse(String(row.binding)), gateRunId: row.run as string | null })));
  }

  /** Check current observations for #37 planning. Never create or consume a reservation. */
  preview(request: QuotaPreparation, expected: readonly QuotaObservation[]): Granted<'projected'> | Blocked {
    return this.#admit('preview', request, expected) as Granted<'projected'> | Blocked;
  }

  prepare(request: QuotaPreparation, expectedObservations?: readonly QuotaObservation[]): Prepared | Blocked {
    return this.#admit('prepare', request, expectedObservations) as Prepared | Blocked;
  }

  bind(request: QuotaRequest, expectedObservations?: readonly QuotaObservation[]): Granted<'reserved'> | Blocked {
    return this.#admit('bind', request, expectedObservations) as Granted<'reserved'> | Blocked;
  }

  /** Single-write convenience only when the protected LaunchIntent already exists. */
  reserve(request: QuotaRequest, expectedObservations?: readonly QuotaObservation[]): Granted<'reserved'> | Blocked {
    return this.#admit('reserve', request, expectedObservations) as Granted<'reserved'> | Blocked;
  }

  forLaunch(request: QuotaRequest, expectedObservations?: readonly QuotaObservation[]): Granted<'authorized'> | Blocked {
    return this.#admit('launch', request, expectedObservations) as Granted<'authorized'> | Blocked;
  }

  /** Post-commit veto only: no projection, credit, hold or writer lock.
   * The Scheduler owns one coherent read snapshot for all these checks. */
  checkHeld(pre: QuotaPreparation, run: string, expected: readonly QuotaObservation[]): Granted<'authorized'> | Blocked {
    const { db, integrated } = this.#ledger;
    requireQuota(integrated && db.isTransaction, 'quota_boundary');
    const now = this.#clock.now();
    if (!isTimestamp(now) || !db.prepare('SELECT 1 FROM control WHERE high<=?').get(now)) return blocked('clock');
    const hold = db.prepare("SELECT binding FROM holds WHERE reservation=? AND run=? AND state='held'")
      .get(pre.spec.reservationId, run);
    if (!hold || !isDeepStrictEqual(JSON.parse(String(hold.binding)), pre)) return blocked('binding');
    const result = assess(db, configuration(db), pre, true, now);
    if (result.kind === 'blocked') return result;
    if (expected.length !== result.facts.observations.length || !result.facts.observations.every(o =>
      expected.some(value => isDeepStrictEqual(o, value)))) return blocked('observation_mismatch');
    return { kind: 'authorized', facts: result.facts };
  }

  #admit(operation: 'preview' | 'prepare' | 'bind' | 'reserve' | 'launch', input: QuotaRequest | QuotaPreparation,
    expectedObservations?: readonly QuotaObservation[]): Decision {
    let pre: QuotaPreparation;
    let expected: readonly QuotaObservation[] | undefined;
    let run: string | null = null;
    try {
      const copy = snapshot(input);
      if ('intent' in copy) {
        if (operation === 'prepare' || operation === 'preview') return blocked('binding');
        pre = preparation(copy);
        run = copy.intent.gateRunId;
      } else {
        if (operation !== 'prepare' && operation !== 'preview') return blocked('binding');
        pre = copy;
      }
      validatePreparation(pre);
      if (expectedObservations !== undefined) {
        if (!Array.isArray(expectedObservations)) return blocked('observation_mismatch');
        expected = snapshot(expectedObservations);
      }
    } catch { return blocked('binding'); }

    const { spec, repositoryId } = pre;
    const { reservationId, attemptId, scope } = spec;
    return this.#ledger.write(db => {
      const policy = configuration(db);
      const now = clockAt(db, this.#clock);
      if (now === null) {
        // A rejected admission still carries shared status evidence. Project
        // it without minting a hold or accepting any numerical credit.
        if (expected) align(db, policy, pre, expected, Number(db.prepare('SELECT high FROM control').get()?.high));
        return blocked('clock');
      }
      const aligned = !expected || align(db, policy, pre, expected, now);
      const prior = db.prepare(`SELECT * FROM holds WHERE reservation=? OR attempt=? OR (repo=? AND run=?)`)
        .all(reservationId, attemptId, repositoryId, run);
      const hold = prior[0];
      if (hold) {
        if (operation === 'preview') return blocked('binding');
        if (prior.length !== 1 || !isDeepStrictEqual(JSON.parse(String(hold.binding)), pre)
          || hold.run !== null && hold.run !== run) return blocked('binding');
        if (hold.state !== 'held') return blocked('settled');
        if (hold.run === null && run !== null) {
          if (operation === 'launch') return blocked('binding');
          // Record the one-way linkage even when a *new* limit forbids launch:
          // the already acquired Gate must still be reconciled/cancelled.
          db.prepare('UPDATE holds SET run=? WHERE reservation=?').run(run, reservationId);
        }
      } else {
        if (operation === 'bind' || operation === 'launch') return blocked('binding');
        for (const previous of db.prepare('SELECT state,stop,binding FROM holds WHERE task=?').all(scope.taskId)) {
          if (previous.state === 'held') return blocked('pending');
          if (previous.stop === 'quota_limited') {
            const saved: QuotaPreparation = JSON.parse(String(previous.binding));
            if (!sameRoute(saved.spec.route, spec.route)) return blocked('route_change');
          } else if (previous.stop) return blocked(previous.stop as BlockReason);
        }
      }
      if (!aligned) return blocked('observation_mismatch');
      const result = assess(db, policy, pre, !!hold, now);
      if (result.kind === 'blocked') return result;
      if (operation === 'preview') return { kind: 'projected', facts: result.facts };
      if (!hold) {
        db.prepare(`INSERT INTO holds(reservation,attempt,task,repo,run,binding,budget,cost,state,created)
          VALUES(?,?,?,?,?,?,?,?,'held',?)`).run(reservationId, attemptId, scope.taskId, repositoryId,
          run, JSON.stringify(pre), result.budget, result.cost, now);
        for (const pool of result.facts.pools) {
          db.prepare('INSERT INTO units VALUES(?,?)').run(reservationId, pool.id);
        }
      }
      return operation === 'prepare' ? { kind: 'prepared', replay: !!hold }
        : { kind: operation === 'launch' ? 'authorized' : 'reserved', facts: result.facts };
    });
  }

  /** Trusted reader supplies the exact retained record under repository admission. */
  settle(input: QuotaRequest, record: AttemptRelease) {
    const { intent, spec, billingScope } = snapshot(input);
    const pre = preparation({ intent, spec, billingScope });
    validatePreparation(pre);
    const { execution, gateRelease, intent: saved } = structuredClone(record);
    requireQuota(isDeepStrictEqual(saved, intent) && isDeepStrictEqual(execution.launchIntent, intent)
      && isDeepStrictEqual(execution.attempt.spec, spec) && execution.reservation.status === 'released'
      && gateRelease === 'confirmed' && !execution.evidenceConflict && execution.exitEvidence, 'quota_release');
    assertExecutionUpdate(execution);
    const digest = fingerprint(execution);
    const used = execution.exitEvidence.kind === 'exit_confirmed';
    const outcome = execution.attempt.completion?.outcome;
    const failure = outcome?.kind === 'failed' ? outcome.error : null;
    const state = used ? 'used' : 'unused';
    return this.#ledger.write(db => {
      const row = db.prepare('SELECT * FROM holds WHERE reservation=?').get(spec.reservationId);
      requireQuota(row && row.run === intent.gateRunId && isDeepStrictEqual(JSON.parse(String(row.binding)), pre), 'quota_binding');
      if (row.state !== 'held') {
        requireQuota(row.state === state && row.release_hash === digest, 'quota_release_conflict');
        return false;
      }
      const now = clockAt(db, this.#clock);
      requireQuota(now !== null && now >= (execution.attempt.completion?.observedAt ?? 0), 'quota_clock');
      const policy = configuration(db);
      for (const event of execution.events ?? []) {
        if (event.kind === 'quota') project(db, policy, event.observation, now);
      }
      if (failure?.kind === 'quota_limited') {
        const window = gate(db, failure.poolId);
        const last = window.sample?.observation;
        const covered = last?.status === 'limited' && last.resetsAt === failure.resetsAt
          && execution.events?.some(e => e.kind === 'quota' && isDeepStrictEqual(e.observation, last));
        if (!covered) {
          restrict(window, failure.poolId, failure.resetsAt, now);
          save(db, failure.poolId, window);
        }
      }
      db.prepare('UPDATE holds SET state=?, settled=?, stop=?, release_hash=? WHERE reservation=?')
        .run(state, now, failure?.kind ?? null, digest, spec.reservationId);
      return true;
    });
  }
}
