import type { Checkpoint, RunSpec, Verification } from '../model.ts';
import type { ReviewDiff } from '../runtime-status/actions-contract.ts';

/** Only the controller reads these records. Not a submission schema. */
export type Result = Readonly<{
  repositoryId: string;
  generation: number;
  spec: RunSpec;
  seal: Checkpoint;
  artifact: ReviewDiff;
  verification: Verification;
}>;

export type Source = Readonly<{
  result: Result;
  // Independent *code* review on the exact result, with controller-approved
  // excerpts. No general logs, paths, URLs or model-supplied attachments.
  evidence: {
    forResult: string;
    reviewer: string;
    verdict: 'accepted' | 'rejected';
    observedAt: number;
    validUntil: number;
    purpose: string;
    before: string;
    after: string;
    checked: string;
    finding: string;
    material: null | { kind: 'pair'; before: string; after: string };
  };
  // Current role assignments from authenticated contexts, not agent output.
  roles: { author: string; editor: string; revision: number };
}>;

export type Plan = Readonly<{
  target: string;
  references: { artifact: string; verification: string; review: string; material: string | null };
  purpose: string;
  before: string;
  after: string;
  checked: string;
  finding: string;
  verification: Verification['verdict'];
  review: Source['evidence']['verdict'];
  validUntil: number;
}>;

export type Copy = Readonly<{
  subject: string; reason: string; effect: string; risk: string; outstanding: string;
  decision: string; suggestion: 'approve' | 'revise' | 'hold'; rationale: string;
}>;

export type Proposal = Pick<Plan, 'target' | 'references'> & { copy: Copy };
export type Candidate = Proposal & Readonly<{ author: string; contentHash: string }>;
export type Confirmation = Readonly<{
  editor: string; target: string; contentHash: string; verdict: 'consistent';
}>;
export type Saved = Readonly<{ draft: Candidate; confirmation: Confirmation }>;

export interface Author {
  readonly identity: string;
  generate(plan: Plan): Promise<unknown>;
}

export interface Editor {
  readonly identity: string;
  // This independent channel can consult its own approved evidence by target.
  // Record its exact witness separately. A reply alone is NOT a witness.
  check(plan: Plan, draft: Candidate): Promise<unknown>;
}

export type Snapshot = Readonly<{
  source: Source | null;
  now: number;
  saved: Saved | null;
  // Independent trusted evidence in the SAME snapshot as the current result.
  // Never inferred from saved, the editor's untrusted response or its hash.
  witness: Confirmation | null;
}>;

export interface NarrativeStore {
  /** Committed, detached snapshot for one Task. Null source if unauthorized,
   * revoked, superseded or incompletely observed. */
  read(): Snapshot;
  /** Re-read under one durable writer and atomically append the pair or
   * rollback on throw. Synchronous, no inference nor external I/O inside. */
  write(derive: (locked: Snapshot) => Saved): void;
}

export type View =
  | { status: 'not_generated' | 'unverified' | 'stale' }
  | { status: 'verified'; plan: Plan; copy: Copy; contentHash: string };
