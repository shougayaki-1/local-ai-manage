import type { RouteStatus } from './contract.ts';

// Browser-visible data is a menu, never launch input or publication authority.
export const actionPath = '/api/v2/actions';
export const reviewDecisions = ['hold_review', 'release_review', 'request_changes', 'withdraw_changes'] as const;
export type ReviewDecision = typeof reviewDecisions[number];
export const reviewActions = ['verify', 'approve', 'publish', 'handoff', ...reviewDecisions] as const;
export const workbenchKinds = ['queue', 'set_priority', 'select_project_route', 'select_issue_route', 'pause', 'resume',
  'disable', 'enable', 'cancel', 'native_resume', 'reconcile', ...reviewActions] as const;
export const canaryKinds = ['register_project', 'fetch_issues', 'enqueue_issue', 'launch_issue'] as const;
export const actionKinds = [...workbenchKinds, ...canaryKinds] as const;
export type ActionKind = typeof actionKinds[number];
export const actionReasons = ['invalid', 'forbidden', 'busy', 'stale', 'unsupported', 'dispatch_paused',
  'disabled', 'occupied', 'auth_error', 'quota_wait', 'billing_blocked', 'reconciling', 'route_denied',
  'evidence_required', 'verification_required', 'review_required', 'approval_required', 'approval_expired', 'decision_pending', 'already_selected',
  'already_complete', 'storage_unknown', 'publication_unknown'] as const;
export type ActionReason = typeof actionReasons[number];

export type ReviewDiff = { base: string; head: string; digest: string; body: string; checkpointId: string };
export type Priority = 1 | 2 | 3; // Same order as Scheduler.order: high, normal, low.
export type NextStep = 'queue' | 'launch_issue' | 'configure' | 'resume_project' | 'enable_project' | 'progress'
  | 'quota_wait' | 'auth_error' | 'reconcile' | 'native_resume' | 'verify' | 'handoff'
  | 'review_held' | 'request_changes' | 'changes_requested' | 'approve' | 'publish' | 'published' | 'blocked' | 'waiting' | 'done';
export type IndependentReview = {
  source: 'synthetic-independent-v1';
  verdict: 'accepted' | 'rejected';
  checkpointId: string;
  base: string;
  head: string;
  digest: string;
  verificationId: string;
  validUntil: number;
};
export type IssueAdvice = {
  projectId: string;
  issueId: string;
  taskId: string;
  next: NextStep;
  optionId: string | null;
  human: boolean;
  routeSource: 'project' | 'issue' | 'unknown';
  priority: Priority | null;
  independent: IndependentReview | null;
};
export type ActionOption = {
  id: string;
  kind: ActionKind;
  priority?: Priority;
  projectId: string;
  issueId: string | null;
  taskId: string | null;
  attemptId: string | null;
  route: RouteStatus | null;
  diff: ReviewDiff | null;
  available: boolean;
  reason: ActionReason | null;
};
export type ActionMenu = { cursor: string; actions: ActionOption[]; advice?: IssueAdvice[] };
export type ActionRequest = { cursor: string; optionId: string; requestId: string };
export type ActionResult = {
  status: 'applied' | 'held' | 'rejected';
  reason: ActionReason | null;
  cursor: string | null;
};

// Created locally by the authenticated transport; never parsed from JSON.
export type ActionGrant = {
  projects: readonly string[];
  accounts: readonly string[];
  capabilities: readonly ActionKind[];
  authorized(): boolean;
};
export interface ActionPort {
  menu(grant: ActionGrant): ActionMenu;
  execute(grant: ActionGrant, request: ActionRequest): Promise<ActionResult>;
}

// The fake verifier checks the exact UTF-8 bytes independently at use.
// These are the only review bodies allowed through the local preview.
export const previewDiffs = [
  { base: '5a3de531efc9df57994b60b3f4f1799281b342871872539fd30ab27f04e11e2f',
    head: '5f05d0cbb0cfd386ca78c5e0a5f0f154e0849f959a5f663c0b9686755e7aaf40',
    digest: 'sha256:f5f55fad733323ae0e7ff206cf26eafe89403d009a36b8205148c143a3960201',
    body: "diff --git a/title.txt b/title.txt\n--- a/title.txt\n+++ b/title.txt\n@@ -1 +1 @@\n-メモ\n+メモ一覧\n" },
  { base: '0aef37736a75710af4d83065c9a88480baad5104a6b4b97b650bac2719ce31f8',
    head: '41619aea45812249ff465a5ef28a58664935c7041d265195b31f41875bf4281b',
    digest: 'sha256:320dae194fcbab166ada9fb8b3068322e3f2b171fba4a3a5aa207942bdbf783b',
    body: "diff --git a/link.txt b/link.txt\n--- a/link.txt\n+++ b/link.txt\n@@ -1 +1 @@\n-もどる\n+戻るる\n" },
  { base: '6f0d6cc2db728bdd1bf36793e9465fcbfe13cfae1cdf3e851dd8291cfd80863c',
    head: '266b8bfb63cc6f092dd03516759f896a84e574fd893b7870e3c105de69d8d3e1',
    digest: 'sha256:364c1e737674208eab25028a3d0e6850405ba7e72d07d1bd34dd9dee9ae96b0a',
    body: "diff --git a/action.txt b/action.txt\n--- a/action.txt\n+++ b/action.txt\n@@ -1 +1 @@\n-決定\n+保存\n" },
] as const;
