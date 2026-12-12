import { isDeepStrictEqual, types } from 'node:util';
import type { StartInput } from './ports.ts';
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

function dataField(value: object, key: string): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return !!descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
}

function hasShape(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !types.isProxy(value)
    && Object.getPrototypeOf(value) === Object.prototype && !Array.isArray(value)
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => dataField(value, key));
}

function stringList(value: unknown): value is string[] {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
    || Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    if (!dataField(value, String(i)) || typeof value[i] !== 'string') return false;
  }
  return true;
}

function validRevision(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function checkpointShape(value: unknown): value is Checkpoint {
  return hasShape(value, ['id', 'scope', 'attemptId', 'worktree', 'diff', 'artifactDigest', 'remainingWork', 'status', 'revision'])
    && typeof value.id === 'string' && value.status === 'sealed' && validRevision(value.revision)
    && typeof value.attemptId === 'string' && typeof value.artifactDigest === 'string' && !!value.artifactDigest
    && hasShape(value.scope, ['projectId', 'issueId', 'taskId', 'policyRevision'])
    && typeof value.scope.projectId === 'string' && typeof value.scope.issueId === 'string'
    && typeof value.scope.taskId === 'string' && validRevision(value.scope.policyRevision)
    && hasShape(value.worktree, ['identity', 'gitCommonDirIdentity'])
    && typeof value.worktree.identity === 'string' && typeof value.worktree.gitCommonDirIdentity === 'string'
    && hasShape(value.diff, ['base', 'head', 'digest']) && typeof value.diff.base === 'string'
    && typeof value.diff.head === 'string' && typeof value.diff.digest === 'string' && stringList(value.remainingWork);
}

/** Inspect own data descriptors before reading any external field. No callbacks or async boundary. */
export function snapshotStartInput(input: unknown): StartInput | null {
  if (typeof input !== 'object' || !input || types.isProxy(input) || !dataField(input, 'kind')) return null;
  const kind = Object.getOwnPropertyDescriptor(input, 'kind')?.value;
  const keys = kind === 'fresh' ? ['kind', 'prompt']
    : ['kind', 'prompt', kind === 'native_resume' ? 'nativeId' : 'checkpoint'];
  if (!hasShape(input, keys) || typeof input.prompt !== 'string') return null;
  const prompt = input.prompt;
  if (kind === 'fresh') return { kind, prompt };
  if (kind === 'native_resume' && typeof input.nativeId === 'string' && input.nativeId) {
    return { kind, prompt, nativeId: input.nativeId };
  }
  if (kind !== 'handoff' || !checkpointShape(input.checkpoint)) return null;
  const cp = input.checkpoint;
  return { kind, prompt, checkpoint: {
    ...cp, scope: { ...cp.scope }, worktree: { ...cp.worktree }, diff: { ...cp.diff }, remainingWork: [...cp.remainingWork],
  } };
}

/** The supervisor checks runtime payload shape, identity and limits before granting start. */
export function startInputMatches(
  spec: RunSpec, value: unknown, source?: Session | Checkpoint,
): boolean {
  const input = snapshotStartInput(value);
  if (!input || input.kind !== spec.intent.kind
    || !Number.isSafeInteger(spec.maxInputBytes) || spec.maxInputBytes < 1) return false;

  const encoder = new TextEncoder();
  const promptBytes = encoder.encode(input.prompt).byteLength;
  if (promptBytes > spec.maxInputBytes) return false;
  if (spec.intent.kind === 'fresh') return source === undefined;
  if (spec.intent.kind === 'native_resume') {
    return input.kind === 'native_resume' && !!source && 'nativeId' in source
      && canResume(source, spec) && input.nativeId === source.nativeId
      && promptBytes + encoder.encode(input.nativeId).byteLength <= spec.maxInputBytes;
  }
  return input.kind === 'handoff' && !!source && 'artifactDigest' in source && source.id === spec.intent.checkpointId && source.status === 'sealed'
    && sameScope(source.scope, spec.scope) && sameDiff(source.diff, spec.diff) && isDeepStrictEqual(input.checkpoint, source)
    && encoder.encode(JSON.stringify([input.prompt, source.remainingWork])).byteLength <= spec.maxInputBytes;
}
