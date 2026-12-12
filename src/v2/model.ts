import type { LaunchIntent } from './launch-intent.ts';

declare const idBrand: unique symbol;

export type Id<Entity extends string> = string & { readonly [idBrand]: Entity };

export function parseId<Entity extends string>(value: string): Id<Entity> {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
    throw new Error('invalid_persistent_id');
  }
  return value as Id<Entity>;
}

export type EpochMs = number;
export type Revision = number;
export type Sequence = number;
export type Versioned = Readonly<{ revision: Revision }>;

export type Worktree = Readonly<{ identity: string; gitCommonDirIdentity: string }>;
export type Diff = Readonly<{ base: string; head: string; digest: string }>;

export type TaskScope = Readonly<{
  projectId: Id<'project'>;
  issueId: Id<'issue'>;
  taskId: Id<'task'>;
  policyRevision: Revision;
}>;

export type TaskStatus =
  | 'queued' | 'reserved' | 'running' | 'verifying' | 'approval_required'
  | 'publishing' | 'review' | 'completed' | 'quota_wait' | 'paused'
  | 'blocked' | 'failed' | 'reconcile_required';

export type Task = Versioned & Readonly<{
  id: Id<'task'>;
  projectId: Id<'project'>;
  issueId: Id<'issue'>;
  generation: number;
  policyRevision: Revision;
  status: TaskStatus;
  attemptId: Id<'attempt'> | null;
  attemptCount: number;
  sessionId: Id<'session'> | null;
  draftPrId: Id<'pullRequest'> | null;
  publication: Readonly<{ checkpointId: Id<'checkpoint'>; diff: Diff }> | null;
  lastOutcome: ExecutionOutcome | null;
  checkpointId: Id<'checkpoint'> | null;
  repairBudget: number;
  repairsUsed: number;
}>;

export type Agent = Versioned & Readonly<{
  id: Id<'agent'>;
  kind: 'codex' | 'claude_code' | 'antigravity' | 'opencode';
  availability: 'available' | 'unavailable' | 'unknown';
  adapterVersion: string;
  protocolVersion: string;
  binaryIdentity: string;
}>;

export type Provider = Versioned & Readonly<{
  id: Id<'provider'>;
  kind: 'remote' | 'local';
  enabled: boolean;
}>;

export type Account = Versioned & Readonly<{
  id: Id<'account'>;
  providerId: Id<'provider'>;
  subject: string;
  billingScope: string;
  ownership: 'verified' | 'unknown' | 'disabled';
}>;

export type AuthProfile = Versioned & Readonly<{
  id: Id<'authProfile'>;
  agentId: Id<'agent'>;
  accountId: Id<'account'>;
  generation: number;
  namespace: string;
  credentialRef: string;
  status: 'authorized' | 'expired' | 'denied' | 'unknown';
}>;

export type AccountIdentity =
  | Readonly<{ status: 'verified'; providerId: Id<'provider'>; subject: string; billingScope: string }>
  | Readonly<{ status: 'unknown' | 'unavailable' }>;

export type QuotaPool = Versioned & Readonly<{
  id: Id<'quotaPool'>;
  providerId: Id<'provider'>;
  owner: string;
  externalPoolId: string;
  scope: string;
  window: string;
  accountIds: readonly Id<'account'>[];
  status: 'verified' | 'unknown' | 'disabled';
}>;

export type QuotaObservation = Readonly<{
  poolId: Id<'quotaPool'>;
  topologyRevision: Revision;
  sequence: Sequence;
  observedAt: EpochMs;
  validUntil: EpochMs;
}> & (
  | Readonly<{ status: 'available' | 'unknown' | 'unavailable' }>
  | Readonly<{ status: 'limited'; resetsAt: EpochMs | null }>
);

export const initialLocalInferenceSlots = 1;

export type MachineCapacity = Versioned & Readonly<{
  id: Id<'machineCapacity'>;
  machineId: Id<'machine'>;
  status: 'available' | 'unavailable' | 'unknown';
  localInferenceSlots: number;
}>;

export type ProfileScope = Readonly<{
  accountId: Id<'account'>;
  profileId: Id<'authProfile'>;
  generation: number;
  namespace: string;
}>;

type RemoteBackend = Readonly<{
  kind: 'remote';
  profile: ProfileScope;
  quotaPoolIds: readonly Id<'quotaPool'>[];
  spend: 'included_only' | 'explicit_budget';
}>;

type LocalBackend = Readonly<{
  kind: 'local';
  capacityId: Id<'machineCapacity'>;
  modelDigest: string;
  effectiveContextTokens: number;
}>;

export type RunRoute = Readonly<{
  agentId: Id<'agent'>;
  providerId: Id<'provider'>;
  model: string;
  effort: string | null;
  backend: RemoteBackend | LocalBackend;
}>;

export type CapabilityOperation = 'execute' | 'native_resume' | 'steer' | 'cancel';

export type Capability = Versioned & Readonly<{
  id: Id<'capability'>;
  route: RunRoute;
  adapterVersion: string;
  protocolVersion: string;
  binaryIdentity: string;
  operation: CapabilityOperation;
  evidenceRef: string;
  observedAt: EpochMs;
  validUntil: EpochMs;
}> & (
  | Readonly<{ status: 'supported'; evidence: 'runtime' }>
  | Readonly<{
      status: 'unknown' | 'unsupported';
      evidence: 'documentation' | 'schema' | 'handshake' | 'runtime';
    }>
);

export type Session = Versioned & Readonly<{
  id: Id<'session'>;
  createdBy: Id<'attempt'>;
  taskId: Id<'task'>;
  route: RunRoute;
  worktree: Worktree;
  nativeId: string;
  namespace: string;
  status: 'active' | 'resumable' | 'invalid' | 'unknown';
}>;

export type Checkpoint = Versioned & Readonly<{
  id: Id<'checkpoint'>;
  scope: TaskScope;
  attemptId: Id<'attempt'>;
  worktree: Worktree;
  diff: Diff;
  artifactDigest: string;
  remainingWork: readonly string[];
  status: 'sealed' | 'superseded' | 'invalid';
}>;

export type StartIntent =
  | Readonly<{ kind: 'fresh' }>
  | Readonly<{ kind: 'native_resume'; sessionId: Id<'session'> }>
  | Readonly<{ kind: 'handoff'; checkpointId: Id<'checkpoint'> }>;

export type RunSpec = Readonly<{
  version: 1;
  scope: TaskScope;
  attemptId: Id<'attempt'>;
  reservationId: Id<'reservation'>;
  fence: string;
  route: RunRoute;
  capabilityRevision: Revision;
  worktree: Worktree;
  diff: Diff;
  sessionNamespace: string;
  intent: StartIntent;
  stage: 'plan' | 'implement' | 'repair';
  expiresAt: EpochMs;
  maxInputBytes: number;
}>;

export type AttemptStatus =
  | 'reserved' | 'launching' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'reconcile_required';

export type Attempt = Versioned & Readonly<{
  id: Id<'attempt'>;
  number: number;
  spec: RunSpec;
  status: AttemptStatus;
  sessionId: Id<'session'> | null;
  lastSequence: Sequence;
  effectiveRoute: RunRoute | null;
  completion: CompletionRecord | null;
}>;

export type ReservationStatus = 'reserved' | 'launching' | 'active' | 'reconciling' | 'released';

export type Reservation = Versioned & Readonly<{
  id: Id<'reservation'>;
  taskId: Id<'task'>;
  attemptId: Id<'attempt'>;
  workerId: Id<'worker'>;
  ownerEpoch: string;
  fence: string;
  expiresAt: EpochMs;
  status: ReservationStatus;
  route: RunRoute;
  worktree: Worktree;
}>;

export type AgentError =
  | Readonly<{
      kind: 'quota_limited';
      poolId: Id<'quotaPool'>;
      resetsAt: EpochMs | null;
      evidence: 'structured';
      diagnosticRef: string;
    }>
  | Readonly<{
      kind: 'content_safety' | 'copyright_filter' | 'unknown_agent_error' | 'network_error'
        | 'auth_error' | 'billing_blocked' | 'context_limited' | 'machine_overloaded' | 'permission_denied';
      evidence: 'structured' | 'versioned_diagnostic' | 'unknown';
      diagnosticRef: string;
    }>;

export type ExecutionOutcome =
  | Readonly<{ kind: 'candidate'; checkpointId: Id<'checkpoint'> }>
  | Readonly<{ kind: 'failed'; error: AgentError }>
  | Readonly<{ kind: 'interrupted' }>
  | Readonly<{ kind: 'unknown' }>;

export type CompletionRecord = Readonly<{
  sequence: Sequence;
  occurredAt: EpochMs;
  observedAt: EpochMs;
  outcome: ExecutionOutcome;
}>;

export type ExecutionOwner = Readonly<{
  reservationId: Id<'reservation'>;
  attemptId: Id<'attempt'>;
  workerId: Id<'worker'>;
  ownerEpoch: string;
  fence: string;
}>;

export type LaunchReceipt = ExecutionOwner & Readonly<{ kind: 'started'; effectiveRoute: RunRoute; launchIntent?: LaunchIntent }>;

/** Supervisor evidence of a quiescent process tree and reconciled execution effects. */
export type ExitReceipt = ExecutionOwner & Readonly<{ kind: 'exit_confirmed' | 'never_started_confirmed'; launchIntent?: LaunchIntent }>;

export type ApprovalTarget =
  | Readonly<{ operation: 'implement' | 'publish'; category: 'db' | 'auth' | 'permission'
      | 'tenant' | 'security' | 'retention'; diff: Diff }>
  | Readonly<{ operation: 'verify'; category: 'local_e2e'; diff: Diff; issueDigest: string; scopeDigest: string }>
  | Readonly<{ operation: 'reevaluate'; category: 'specification'; issueDigest: string }>;

export type Approval = Versioned & Readonly<{
  id: Id<'approval'>;
  scope: TaskScope;
  target: ApprovalTarget;
}> & (
  | Readonly<{ status: 'pending' }>
  | Readonly<{ status: 'granted' | 'rejected' | 'revoked' | 'stale'; actorId: string;
      source: 'local' | 'github'; decidedAt: EpochMs; expiresAt: EpochMs }>
);

export type Verification = Readonly<{
  scope: TaskScope;
  checkpointId: Id<'checkpoint'>;
  diff: Diff;
  verdict: 'passed' | 'failed' | 'blocked';
  evidenceRef: string;
}>;
