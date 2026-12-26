import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isTimestamp } from '../authority.ts';
import { acceptQuotaObservation } from '../observations.ts';
import type { QuotaObservation, QuotaPool } from '../model.ts';
import { blocked, requireQuota, validateSample } from './contract.ts';
import type { Blocked, QuotaSample } from './contract.ts';

type Limit = {
  firstUnknown: number | null;
  unknownCount: number;
  retryAt: number;
};

export type Window = {
  sample: QuotaSample | null;
  limit: Limit | null;
  conflict: number | null;
  statusOnly: boolean;
};

export const emptyWindow = (): Window => ({ sample: null, limit: null, conflict: null, statusOnly: false });

function open(limit: Limit, now: number) {
  return limit.unknownCount >= 6 || limit.firstUnknown !== null && now - limit.firstUnknown >= 86_400_000;
}

/** A retry timestamp is the earliest *observation*, not a promise of capacity. */
export function restrict(window: Window, poolId: string, reset: number | null, now: number) {
  const prior = window.limit;
  const next = prior ?? { firstUnknown: null, unknownCount: 0, retryAt: 0 };
  if (reset !== null && isTimestamp(reset) && reset > now) {
    next.retryAt = Math.max(next.retryAt, reset);
  } else {
    next.firstUnknown ??= now;
    const count = ++next.unknownCount;
    // Stable jitter across restart; retries of the same observation never increment the counter.
    const jitter = createHash('sha256').update(JSON.stringify([poolId, count, now])).digest().readUInt16LE() % 10_000;
    const delay = Math.min(3_600_000, 60_000 * 2 ** Math.min(6, count - 1) + jitter);
    next.retryAt = Math.max(next.retryAt, Math.min(Number.MAX_SAFE_INTEGER, now + delay));
  }
  window.limit = next;
}

function recover(window: Window, observation: QuotaObservation, remaining: number | null, now: number) {
  if (window.limit && observation.status === 'available' && remaining !== null
    && remaining > 0 && !open(window.limit, now)
    && observation.observedAt >= window.limit.retryAt && now < observation.validUntil) window.limit = null;
}

export type Reading = 'status' | 'measured' | 'skew';

/** Status and skewed observations can lower, never create, capacity. Keep a
 * skewed count only for conflict detection until a trusted measurement. */
export function ingest(window: Window, pool: QuotaPool, sample: QuotaSample, now: number, mode: Reading | boolean = false) {
  validateSample(sample);
  const reading = typeof mode === 'boolean' ? (mode ? 'status' : 'measured') : mode;
  const statusOnly = reading !== 'measured';
  const { observation } = sample;
  const prior = window.sample?.observation ?? null;
  requireQuota(observation.poolId === pool.id && observation.topologyRevision === pool.revision, 'quota_topology');
  if (prior && observation.sequence < prior.sequence) return false;
  if (window.conflict !== null && observation.sequence <= window.conflict) {
    // Conflicting evidence cannot restore capacity. A later known reset on
    // that same cursor can extend the hold without counting another failure.
    if (observation.sequence === window.conflict && observation.status === 'limited'
      && observation.resetsAt !== null && observation.resetsAt > now
      && acceptQuotaObservation(null, observation, now) === observation) {
      restrict(window, pool.id, observation.resetsAt, now);
    }
    return false;
  }
  if (prior && observation.sequence === prior.sequence) {
    if (!isDeepStrictEqual(prior, observation)) {
      window.conflict = prior.sequence;
      // A conflicting copy of the same limit may extend a reset, but
      // differences in freshness are not another independent failure.
      if (observation.status === 'limited' && (prior.status !== 'limited'
        || observation.resetsAt !== null && observation.resetsAt > now
        || prior.resetsAt !== null && prior.resetsAt > now)) {
        restrict(window, pool.id, observation.resetsAt, now);
      }
    } else if (reading !== 'status') {
      if ((!window.statusOnly || window.sample?.remaining !== null) && sample.remaining !== window.sample?.remaining) {
        window.conflict = prior.sequence;
      } else if (window.statusOnly) {
        window.sample = sample;
        if (!statusOnly) {
          window.statusOnly = false;
          recover(window, observation, sample.remaining, now);
          return true;
        }
      }
    }
    return false;
  }
  const valid = acceptQuotaObservation(prior, observation, now) === observation;
  if (!valid || prior && observation.observedAt < prior.observedAt) {
    // A regressed provider timestamp cannot credit units. Retain the
    // restriction from this otherwise valid, newer sequence exactly once.
    if (valid && observation.status === 'limited') restrict(window, pool.id, observation.resetsAt, now);
    window.conflict = Number.isSafeInteger(observation.sequence) ? observation.sequence : prior?.sequence ?? 0;
    return false;
  }
  window.sample = sample;
  window.statusOnly = statusOnly;
  window.conflict = null;
  if (observation.status === 'limited') restrict(window, pool.id, observation.resetsAt, now);
  else if (!statusOnly) recover(window, observation, sample.remaining, now);
  return true;
}

export function windowBlock(window: Window, now: number, required: number): Blocked | null {
  if (window.conflict !== null) return blocked('conflict');
  if (window.limit) {
    if (open(window.limit, now)) return blocked('circuit_open');
    return blocked('quota_limited', window.limit.retryAt);
  }
  if (!window.sample) return blocked('unmeasured');
  const { observation, remaining } = window.sample;
  if (observation.observedAt > now || observation.validUntil <= now) return blocked('stale');
  if (observation.status !== 'available') return blocked('unavailable');
  if (window.statusOnly || remaining === null) return blocked('capacity_unknown');
  return remaining < required ? blocked('capacity') : null;
}
