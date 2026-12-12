import { canResume, isTimestamp, sameDiff, sameScope, sameWorktree } from './authority.ts';
import type { AgentError, Checkpoint, EpochMs, Id, QuotaObservation, RunSpec, Session } from './model.ts';
import type { StartInput } from './ports.ts';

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

/** The supervisor checks payload identity and limits just before handing it to the adapter. */
export function startInputMatches(
  spec: RunSpec, input: StartInput, source?: Session | Checkpoint,
): boolean {
  const encoder = new TextEncoder();
  if (!Number.isSafeInteger(spec.maxInputBytes) || spec.maxInputBytes < 1
    || encoder.encode(input.prompt).byteLength > spec.maxInputBytes) return false;
  if (spec.intent.kind === 'fresh') return input.kind === 'fresh' && source === undefined;
  if (spec.intent.kind === 'native_resume' && input.kind === 'native_resume' && source && 'nativeId' in source) {
    return canResume(source, spec) && input.nativeId === source.nativeId;
  }
  if (spec.intent.kind !== 'handoff' || input.kind !== 'handoff' || !source || !('artifactDigest' in source)) return false;
  const checkpoint = input.checkpoint;
  return source.id === spec.intent.checkpointId && checkpoint.id === source.id && checkpoint.status === 'sealed'
    && source.status === 'sealed' && checkpoint.revision === source.revision && checkpoint.attemptId === source.attemptId
    && sameScope(source.scope, spec.scope) && sameScope(checkpoint.scope, source.scope)
    && sameWorktree(checkpoint.worktree, source.worktree) && sameDiff(checkpoint.diff, source.diff)
    && sameDiff(source.diff, spec.diff) && checkpoint.artifactDigest === source.artifactDigest
    && checkpoint.remainingWork.length === source.remainingWork.length
    && checkpoint.remainingWork.every((item, i) => item === source.remainingWork[i])
    && encoder.encode(JSON.stringify([input.prompt, checkpoint.remainingWork])).byteLength <= spec.maxInputBytes;
}
