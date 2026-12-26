// Browser-safe wire contract. Never import the Controller implementation here.
import type { BriefView, Disposition } from './brief-catalog.ts';
import type { IndependentReview, Priority } from './actions-contract.ts';

// All times are epoch milliseconds. Null is absence, never zero or "verified".
export type Freshness = 'current' | 'unmeasured' | 'unknown' | 'stale' | 'unavailable' | 'reconciling';
export type Observation = {
  freshness: Freshness;
  observedAt: number | null;
  validUntil: number | null;
};
export type RouteStatus = {
  agentId: string;
  providerId: string;
  accountId: string | null;
  model: string | null;
  effort: string | null;
  poolIds: string[];
};
export type IssueStatus = {
  /** Only for an interactive fixture, from the committed catalog, never browser input. */
  plan?: { priority: Priority; routeSource: 'project' | 'issue' };
  id: string;
  number: number | null;
  title: string | null;
  route: RouteStatus | null;
  waitReason: string | null;
  retryAt: number | null;
};
export type ProjectStatus = {
  id: string;
  repositoryId: string;
  repository: string | null;
  policyRevision: number | null;
  status: 'enabled' | 'paused' | 'disabled';
  gate: 'idle' | 'reserved' | 'released' | 'reconciling';
  issues: IssueStatus[];
};
export const historyLimit = 8;
export type SessionEvent = {
  kind: 'session' | 'progress' | 'quota' | 'complete';
  sequence: number;
  occurredAt: number;
};
export type SessionStatus = {
  history?: SessionEvent[] | null;
  id: string;
  status: 'active' | 'resumable' | 'invalid' | 'unknown';
  lastSequence: number;
  progressEvents: number;
};
export type AttemptStatus = {
  id: string;
  number: number;
  status: 'reserved' | 'launching' | 'running' | 'succeeded' | 'failed' | 'interrupted' | 'reconcile_required';
  stage: 'plan' | 'implement' | 'repair';
  reservation: 'reserved' | 'launching' | 'active' | 'reconciling' | 'released';
  gateConfirmed: boolean;
  route: RouteStatus;
  effectiveRoute: RouteStatus | null;
  session: SessionStatus | null;
  lastSequence: number;
  pendingReports: number;
};
export type TaskStatus = {
  id: string;
  projectId: string;
  issueId: string;
  revision: number;
  status: 'queued' | 'reserved' | 'running' | 'verifying' | 'approval_required' | 'publishing' | 'review'
    | 'completed' | 'quota_wait' | 'paused' | 'blocked' | 'failed' | 'reconcile_required';
  waitReason: string | null;
  stopReason: string | null;
  recovery: 'none' | 'reconciling' | 'blocked' | 'review';
  checkpointId: string | null;
  attempt: AttemptStatus | null;
  telemetry: Observation & { heartbeatAt: number | null };
};
export type AccountStatus = Observation & {
  id: string;
  alias: string | null;
  providerId: string;
  auth: 'authorized' | 'expired' | 'denied' | 'unknown' | 'unavailable';
  routes: RouteStatus[];
};
export type AgentStatus = Observation & {
  id: string;
  kind: 'codex' | 'claude_code' | 'antigravity' | 'opencode' | 'unknown';
  availability: 'available' | 'unavailable' | 'unknown';
};
export type QuotaStatus = Observation & {
  id: string;
  window: string | null;
  status: 'available' | 'limited' | 'unknown' | 'unavailable';
  remaining: number | null;
  held: number;
  resetsAt: number | null;
  retryAt: number | null;
};
export type ReviewStatus = {
  brief?: BriefView;
  disposition?: Disposition | null;
  independent?: IndependentReview;
  taskId: string;
  checkpointId: string | null;
  diff: { base: string; head: string; digest: string } | null;
  verification: 'passed' | 'failed' | 'blocked' | 'unmeasured' | 'stale';
  approval: 'pending' | 'granted' | 'rejected' | 'revoked' | 'stale' | 'unmeasured';
  approvalExpiresAt: number | null;
  draftPrId: string | null;
};
export type RuntimeSnapshot = {
  schemaVersion: 1;
  source: 'synthetic';
  readOnly: boolean;
  generation: string;
  revision: number;
  cursor: string;
  observedAt: number;
  paused: boolean;
  projects: ProjectStatus[];
  tasks: TaskStatus[];
  accounts: AccountStatus[];
  quota: QuotaStatus[];
  agents: AgentStatus[];
  reviews: ReviewStatus[];
};
export const statusPaths = { snapshot: '/api/v2/snapshot', events: '/api/v2/events' } as const;

// Explicit opt-in keeps the original strict v1 wire shape readable by older previews.
export const historyPaths = { snapshot: '/api/v2/history/snapshot', events: '/api/v2/history/events' } as const;
