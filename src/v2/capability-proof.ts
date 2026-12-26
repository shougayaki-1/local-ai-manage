import { isTimestamp, sameRoute } from './authority.ts';
import type { Agent, Capability, RunRoute } from './model.ts';

// Check one source at a time, before selecting positives or intersecting
// profile and runtime observations. An unrelated revision cannot grant or
// contradict the revision chosen for this attempt.
export function uniqueProofs(rows: readonly Capability[], agent: Agent, route: RunRoute,
  now: number, revision?: number): Capability[] {
  if (!isTimestamp(now)) return [];
  const groups = new Map<string, Capability | null>();
  for (const c of rows) {
    if (c.adapterVersion !== agent.adapterVersion || c.protocolVersion !== agent.protocolVersion
      || c.binaryIdentity !== agent.binaryIdentity || !sameRoute(c.route, route)
      || (revision !== undefined && c.revision !== revision)
      || !isTimestamp(c.observedAt) || !isTimestamp(c.validUntil) || !(c.observedAt <= now && now < c.validUntil)) continue;
    const key = c.operation + ':' + c.revision;
    groups.set(key, groups.has(key) ? null : c);
  }
  // A malformed reference is unusable, but it must still have counted
  // when deciding whether another active row was ambiguous.
  return [...groups.values()].filter((c): c is Capability =>
    c !== null && typeof c.evidenceRef === 'string' && c.evidenceRef.trim().length > 0);
}
