import { matchOllamaPin, type OllamaPin } from './catalog.ts';

// GET /api/ps shares the catalog identity fields. Only the loaded runner's
// context_length is evidence of its limit, never the model's design maximum.
export function runnerContext(payload: unknown, pin: OllamaPin): number | null {
  const match = matchOllamaPin(payload, pin);
  if (match.status !== 'matched') return null;
  const { models } = payload as { models: Record<string, unknown>[] };
  const limit = models.find(row => row.name === match.model.name)?.context_length;
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? limit : null;
}

// Admission only. CLI context discovery remains a point-in-time observation.
export function runnerWindow(payload: unknown, pin: OllamaPin) {
  const limit = runnerContext(payload, pin);
  if (limit === null) return null;
  const { models } = payload as { models: Record<string, unknown>[] };
  const row = models.find(item => item.name === pin.name);
  if (!row) return null;
  if (!('expires_at' in row)) return { limit, expiresAt: null };
  const value = row.expires_at;
  // Go RFC3339Nano. Require a zone and reject dates that JS would roll
  // forward. Drop sub-millisecond precision rather than extending the lease.
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value))
    return null;
  const local = value.slice(0, 19);
  const utc = Date.parse(local + 'Z');
  const expiresAt = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 19) !== local
    || !Number.isSafeInteger(expiresAt) || expiresAt < 0) return null;
  return { limit, expiresAt };
}
