import { isTimestamp, sameRoute, supports } from './authority.ts';
import { parseId, type Agent, type Capability, type CapabilityOperation, type RunSpec } from './model.ts';
import { checkRoute, copyData, fields, token } from './project-registry/policy.ts';

const operations = ['execute', 'native_resume', 'cancel', 'steer'] as const;
type Reason = 'missing' | 'conflict' | 'invalid' | 'route' | 'build' | 'revision' | 'stale' | 'unavailable' | 'unconfirmed';
export type CapabilityFinding = Readonly<{ operation: CapabilityOperation } & (
  | { status: 'unknown'; reason: Reason }
  | { status: 'supported' | 'unsupported'; evidence: Capability['evidence']; observedAt: number; validUntil: number }
)>;

function unknown(operation: CapabilityOperation, reason: Reason): CapabilityFinding {
  return { operation, status: 'unknown', reason };
}

// Inspect one complete discovery response for one trusted attempt. Never
// merge responses or select the most optimistic duplicate. No authority,
// credential, raw reference or adapter-supplied free text is returned.
export function auditCapabilities(spec: RunSpec, agent: Agent, response: readonly Capability[],
  now: number): CapabilityFinding[] {
  try {
    spec = copyData(spec);
    agent = copyData(agent);
    const rows = copyData(response);
    parseId(spec.attemptId);
    checkRoute(spec.route);
    if (spec.version !== 1 || !isTimestamp(now) || !isTimestamp(spec.expiresAt)
      || !isTimestamp(spec.capabilityRevision) || spec.capabilityRevision < 1
      || ![agent.binaryIdentity, agent.protocolVersion, agent.adapterVersion].every(token)
      || !Array.isArray(rows) || rows.length > 64) throw Error();
    const seen = new Set<string>();
    for (const c of rows) {
      fields(c, 'id route adapterVersion protocolVersion binaryIdentity operation revision evidenceRef status evidence observedAt validUntil');
      checkRoute(c.route);
      if (seen.has(parseId(c.id)) || !operations.includes(c.operation)) throw Error();
      seen.add(c.id);
    }
    return operations.map((operation): CapabilityFinding => {
      const choices = rows.filter(row => row.operation === operation);
      const c = choices[0];
      if (!c) return unknown(operation, 'missing');
      if (choices.length !== 1) return unknown(operation, 'conflict');
      if (agent.availability !== 'available') return unknown(operation, 'unavailable');
      if (agent.id !== spec.route.agentId || !sameRoute(spec.route, c.route)
        || spec.route.backend.kind === 'remote' && spec.sessionNamespace !== spec.route.backend.profile.namespace)
        return unknown(operation, 'route');
      if (c.adapterVersion !== agent.adapterVersion || c.protocolVersion !== agent.protocolVersion
        || c.binaryIdentity !== agent.binaryIdentity) return unknown(operation, 'build');
      if (c.revision !== spec.capabilityRevision) return unknown(operation, 'revision');
      if (!isTimestamp(c.observedAt) || !isTimestamp(c.validUntil) || c.observedAt > now
        || now >= c.validUntil || now >= spec.expiresAt) return unknown(operation, 'stale');
      if (typeof c.evidenceRef !== 'string' || !c.evidenceRef.trim()
        || !['runtime', 'documentation', 'schema', 'handshake'].includes(c.evidence)) return unknown(operation, 'invalid');
      if (c.status !== 'unsupported' && !supports(c, operation, agent, spec, now)) return unknown(operation, 'unconfirmed');
      return { operation, status: c.status === 'unsupported' ? 'unsupported' : 'supported',
        evidence: c.evidence, observedAt: c.observedAt, validUntil: c.validUntil };
    });
  } catch { return operations.map(op => unknown(op, 'invalid')); }
}
