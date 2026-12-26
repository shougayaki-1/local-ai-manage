import type { OwnershipGate, RepositoryAdmission } from '../execution-ownership/gate.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import type { Approval, ApprovalTarget, Checkpoint, Diff, Id, RunSpec, TaskScope, Verification } from '../model.ts';
import type { AuditEvent, Clock, ExecutionStore } from '../ports.ts';

/** No file paths, verification artifacts, approval details, credentials or Issue text go to this port. */
export type Target = Readonly<{
  repositoryId: string;
  issueExternalId: string;
  issueNumber: number;
  publisherId: string;
  baseRef: string;
  headRef: string;
  marker: string;
  diff: Diff;
}>;

export type PullId = Readonly<{ databaseId: string; number: number }>;
export type RemotePull = PullId & Readonly<{
  repositoryId: string;
  headRepositoryId: string;
  authorId: string;
  marker: string;
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
}>;

/** Complete includes closed PRs and all matches by marker OR head, not just the first search hit. */
export type Inspection =
  | Readonly<{ kind: 'unknown' }>
  | Readonly<{
      kind: 'complete';
      repositoryId: string;
      issueExternalId: string;
      issueNumber: number;
      baseRef: string;
      baseSha: string;
      headRef: string;
      head: Diff | null;
      pulls: readonly RemotePull[];
    }>;

export interface GitHubPublication {
  inspect(target: Target): Promise<Inspection>;
  /** Dispatch synchronously. Ref creation only; never replace a branch. Enforce the expected remote state at send. */
  pushNewHead(target: Target, expectedHead: null): Promise<void>;
  /** Draft only, no merge method. Check both SHAs, repository, and absence again at the boundary. */
  createDraft(target: Target, expectedHead: string): Promise<void>;
}

export type PublicationJob = Pick<LaunchIntent, 'repositoryId' | 'taskId' | 'attemptId'>;
export type Intent = Readonly<{
  job: PublicationJob;
  scope: TaskScope;
  generation: number;
  checkpointId: Id<'checkpoint'>;
  evidenceRef: string;
  categories: readonly string[];
  key: string;
  target: Target;
  draftPrId: Id<'pullRequest'>;
}>;

export type Publication = Readonly<{ intent: Intent; audit: AuditEvent }> & (
  | Readonly<{ phase: 'intended' | 'pushing' | 'pushed' | 'creating'; pull: null }>
  | Readonly<{ phase: 'draft' | 'acknowledged'; pull: PullId }>
);

export interface PublicationOutbox {
  /** When supported, durably reject clock regression across all writers before evaluating grants. */
  readonly observeTime?: (now: number) => void;
  /** Hold the clock writer only through synchronous dispatch. Never await the network under this fence. */
  readonly withSendClock?: <T>(expected: Publication, tick: () => number, start: (now: number) => T) => T;
  /** Detached values. Rejection/response loss requires reread. Never rewind a send marker. */
  read(taskId: Id<'task'>): Publication | null;
  pending(): readonly PublicationJob[];
  /** Atomic, durable CAS on exact predecessor. Serialize by physical Issue across agents and Tasks. */
  append(expected: Publication | null, entry: Publication): void;
}

/** Trusted current projection, not a bag of arguments from an API request or Agent. */
export type PublicationAuthority = Readonly<{
  repositoryId: string;
  issueExternalId: string;
  issueNumber: number;
  baseRef: string;
  headPrefix: 'v2/publish/';
  canPublish: boolean;
  draftOnly: boolean;
  deploymentDisabled: boolean;
  currentPolicyRevision: number;
  currentDiff: Diff;
  requiredApprovals: readonly ApprovalTarget[];
  publisherId: string;
  activeGeneration: number;
  verification: Verification;
  /** Current, independently authenticated decision per required category, not historical grants. */
  approvals: readonly Approval[];
}>;

export interface Publisher {
  store: Pick<ExecutionStore, 'read' | 'readAttempt' | 'launchBlocked' | 'commitTask'>;
  gate: Pick<OwnershipGate, 'status' | 'launchState'>;
  withAdmission: RepositoryAdmission;
  /** Synchronous writer fence: reject outstanding or contradictory Supervisor reports. */
  withClearEvidence<T>(intent: LaunchIntent, action: () => T): T;
  current(spec: RunSpec, checkpoint: Checkpoint): PublicationAuthority;
  clock: Clock;
  outbox: PublicationOutbox;
  github: GitHubPublication;
}
