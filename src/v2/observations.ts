import { canResume, isTimestamp, sameDiff, sameScope } from './authority.ts';
import type { AgentError, Checkpoint, EpochMs, Id, QuotaObservation, RunSpec, Session } from './model.ts';

type NormalizedCode = Exclude<AgentError['kind'], 'unknown_agent_error'>;

export type AgentSignal = Readonly<{
  kind: NormalizedCode;
  evidence: 'structured' | 'versioned_diagnostic';
  poolId?: Id<'quotaPool'>;
  resetsAt?: EpochMs | null;
}>;

/** Adapters supply normalized evidence. Arbitrary messages and retry counts are diagnostics only. */
export function classifyAgentError(
  signals: readonly AgentSignal[], diagnosticRef: string, spec: RunSpec, now: EpochMs,
): AgentError {
  const unknown: AgentError = { kind: 'unknown_agent_error', evidence: 'unknown', diagnosticRef };
  const signal = signals[0];
  if (!signal || signals.some(other => other.kind !== signal.kind)) return unknown;
  if (signal.kind !== 'quota_limited') {
    return {
      kind: signal.kind, diagnosticRef,
      evidence: signals.some(other => other.evidence === 'structured') ? 'structured' : 'versioned_diagnostic',
    };
  }

  const { backend } = spec.route;
  if (backend.kind !== 'remote' || !signal.poolId || !backend.quotaPoolIds.includes(signal.poolId)
    || signals.some(other => other.evidence !== 'structured' || other.poolId !== signal.poolId)) return unknown;
  const resetsAt = signal.resetsAt;
  return {
    kind: 'quota_limited', poolId: signal.poolId, evidence: 'structured', diagnosticRef,
    resetsAt: isTimestamp(now) && resetsAt != null && isTimestamp(resetsAt) && resetsAt > now
      && signals.every(other => other.resetsAt === resetsAt) ? resetsAt : null,
  };
}

/** Same pool/topology observations may advance only by sequence. */
export function acceptQuotaObservation(
  previous: QuotaObservation | null, next: QuotaObservation, observedAt: EpochMs,
): QuotaObservation | null {
  if (!Number.isSafeInteger(next.sequence) || next.sequence < 1 || !isTimestamp(observedAt)
    || !isTimestamp(next.observedAt) || next.observedAt > observedAt
    || !isTimestamp(next.validUntil) || next.validUntil <= next.observedAt) return previous;
  if (previous && (next.poolId !== previous.poolId || next.topologyRevision !== previous.topologyRevision
    || next.sequence <= previous.sequence)) return previous;
  return next;
}

function hasShape(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function matchesCheckpoint(value: unknown, source: Checkpoint): boolean {
  if (!hasShape(value, ['id', 'scope', 'attemptId', 'worktree', 'diff', 'artifactDigest', 'remainingWork', 'status', 'revision'])
    || typeof value.id !== 'string' || value.id !== source.id || value.status !== 'sealed'
    || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0
    || value.revision !== source.revision || typeof value.attemptId !== 'string' || value.attemptId !== source.attemptId
    || typeof value.artifactDigest !== 'string' || !value.artifactDigest || value.artifactDigest !== source.artifactDigest
    || !hasShape(value.scope, ['projectId', 'issueId', 'taskId', 'policyRevision'])
    || value.scope.projectId !== source.scope.projectId || value.scope.issueId !== source.scope.issueId
    || value.scope.taskId !== source.scope.taskId || value.scope.policyRevision !== source.scope.policyRevision
    || !hasShape(value.worktree, ['identity', 'gitCommonDirIdentity'])
    || value.worktree.identity !== source.worktree.identity || value.worktree.gitCommonDirIdentity !== source.worktree.gitCommonDirIdentity
    || !hasShape(value.diff, ['base', 'head', 'digest']) || value.diff.base !== source.diff.base
    || value.diff.head !== source.diff.head || value.diff.digest !== source.diff.digest
    || !Array.isArray(value.remainingWork) || value.remainingWork.length !== source.remainingWork.length
    || Reflect.ownKeys(value.remainingWork).length !== value.remainingWork.length + 1) return false;

  for (const [index, item] of value.remainingWork.entries()) {
    if (typeof item !== 'string' || item !== source.remainingWork[index]) return false;
  }
  return true;
}

/** The supervisor checks runtime payload shape, identity and limits before granting start. */
export function startInputMatches(
  spec: RunSpec, input: unknown, source?: Session | Checkpoint,
): boolean {
  const keys = spec.intent.kind === 'fresh' ? ['kind', 'prompt']
    : ['kind', 'prompt', spec.intent.kind === 'native_resume' ? 'nativeId' : 'checkpoint'];
  if (!hasShape(input, keys) || input.kind !== spec.intent.kind || typeof input.prompt !== 'string'
    || !Number.isSafeInteger(spec.maxInputBytes) || spec.maxInputBytes < 1) return false;

  const encoder = new TextEncoder();
  const promptBytes = encoder.encode(input.prompt).byteLength;
  if (promptBytes > spec.maxInputBytes) return false;
  if (spec.intent.kind === 'fresh') return source === undefined;
  if (spec.intent.kind === 'native_resume') {
    return typeof input.nativeId === 'string' && input.nativeId.length > 0 && !!source && 'nativeId' in source
      && canResume(source, spec) && input.nativeId === source.nativeId
      && promptBytes + encoder.encode(input.nativeId).byteLength <= spec.maxInputBytes;
  }
  return !!source && 'artifactDigest' in source && source.id === spec.intent.checkpointId && source.status === 'sealed'
    && sameScope(source.scope, spec.scope) && sameDiff(source.diff, spec.diff) && matchesCheckpoint(input.checkpoint, source)
    && encoder.encode(JSON.stringify([input.prompt, source.remainingWork])).byteLength <= spec.maxInputBytes;
}
