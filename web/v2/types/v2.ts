export type NavSection =
  | 'dashboard'
  | 'projects'
  | 'issues'
  | 'sessions'
  | 'agents'
  | 'reviews'
  | 'settings';

export type IssueState =
  | 'queued'
  | 'running'
  | 'rate_limited'
  | 'paused'
  | 'approval_required'
  | 'failed'
  | 'review'
  | 'completed'
  | 'blocked'
  | 'unknown';

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh';

export type AgentId = 'codex' | 'claude-code' | 'opencode' | 'antigravity' | 'ollama';

export type PriorityLevel = 'P0' | 'P1' | 'P2' | 'P3';

export type VerificationPolicy = 'manual' | 'local-automatic';

export type WorkflowStage = 'prepare' | 'implement' | 'verify' | 'publish';

export type ThemeModeSetting = 'system' | 'light' | 'dark';

export interface ProjectItem {
  id: string;
  repo: string;
  localPath: string;
  defaultBranch: string;
  defaultAgent: AgentId;
  defaultModel: string;
  defaultEffort: EffortLevel;
  maxConcurrency: number;
  activeRuns: number;
  enabled: boolean;
  paused: boolean;
  verificationPolicy: VerificationPolicy;
  approvedChecks: string[];
  registryValid: boolean;
  registryValidationNote: string;
  lastSyncedAt: string;
}

export interface IssueRunAttempt {
  attemptNumber: number;
  sessionId: string;
  agent: AgentId;
  model: string;
  effort: EffortLevel | null;
  startedAt: string;
  endedAt: string | null;
  outcome: 'running' | 'completed' | 'failed' | 'rate_limited' | 'paused' | 'aborted';
  summary: string;
}

export interface IssueItem {
  id: string;
  projectId: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  labels: string[];
  priority: PriorityLevel;
  state: IssueState;
  stateReason: string;
  stage: WorkflowStage;
  agent: AgentId | null;
  configuredModel: string | null;
  launchedModel: string | null;
  confirmedModel: string | null;
  effort: EffortLevel | null;
  dependencies: number[];
  nextRetryAt: string | null;
  prNumber: number | null;
  prUrl: string | null;
  worktreeBranch: string | null;
  approvalCategories: string[];
  updatedAt: string;
  attempts: IssueRunAttempt[];
}

export interface SessionMessage {
  id: string;
  at: string;
  role: 'system' | 'user' | 'agent';
  text: string;
}

export interface SessionLogEntry {
  id: string;
  at: string;
  level: 'INFO' | 'WARN' | 'ERROR';
  source: string;
  message: string;
}

export interface SessionHistoryEntry {
  id: string;
  startedAt: string;
  endedAt: string;
  agent: AgentId;
  model: string;
  effort: EffortLevel | null;
  handoffMode: 'native_resume' | 'checkpoint_handoff' | 'initial';
  outcome: 'completed' | 'rate_limited' | 'paused' | 'failed' | 'aborted';
  note: string;
}

export interface SessionItem {
  id: string;
  projectId: string;
  repo: string;
  issueNumber: number;
  issueTitle: string;
  agent: AgentId;
  configuredModel: string;
  launchedModel: string | null;
  confirmedModel: string | null;
  effort: EffortLevel | null;
  stage: WorkflowStage;
  state: IssueState;
  branch: string;
  worktreePath: string;
  startedAt: string;
  endedAt: string | null;
  elapsedSeconds: number;
  supportsPause: boolean;
  supportsResume: boolean;
  supportsCancel: boolean;
  supportsInstruction: boolean;
  nativeResumeAvailable: boolean;
  unsupportedNote?: string;
  messages: SessionMessage[];
  logs: SessionLogEntry[];
  history: SessionHistoryEntry[];
}

export interface AgentQuotaInfo {
  status: 'observed' | 'rate_limited' | 'unavailable' | 'local_unlimited';
  poolKey: string;
  usedPercent: number | null;
  remainingLabel: string;
  resetAt: string | null;
  observedAt: string | null;
  stale: boolean;
  note: string;
}

export interface AgentItem {
  id: AgentId;
  name: string;
  providerLabel: string;
  accountAlias: string;
  authStatus: 'authenticated' | 'unauthenticated' | 'limited' | 'not_required' | 'unknown';
  authDetail: string;
  runtimeStatus: 'running' | 'idle' | 'rate_limited' | 'disconnected' | 'unknown';
  activeWorkers: number;
  maxConcurrency: number;
  availableModels: string[];
  supportedEfforts: EffortLevel[];
  quota: AgentQuotaInfo;
  fallbackPolicy: 'none' | 'approved_local_only';
  capabilities: {
    streaming: boolean;
    nativeResume: boolean;
    cancel: boolean;
    quotaInspection: boolean;
  };
  capabilityNote: string;
}

export interface ReviewCheckResult {
  name: string;
  status: 'passed' | 'failed' | 'skipped' | 'not_run';
  durationSeconds: number | null;
  summary: string;
}

export interface ReviewFileDiff {
  path: string;
  status: 'modified' | 'added' | 'deleted';
  additions: number;
  deletions: number;
  hunks: string[];
}

export interface ReviewItem {
  id: string;
  projectId: string;
  repo: string;
  issueNumber: number;
  issueTitle: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  isDraft: boolean;
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  diffDigest: string;
  diffStale: boolean;
  status: 'pending' | 'approved' | 'rejected' | 'changes_requested';
  approvalCategories: string[];
  approval?: { baseSha: string; headSha: string; diffDigest: string; categories: string[] };
  agent: AgentId;
  model: string;
  effort: EffortLevel | null;
  updatedAt: string;
  checks: ReviewCheckResult[];
  files: ReviewFileDiff[];
  reviewNotes: string[];
}

export interface AppSettings {
  modelSelectionPolicy: 'fixed_project_default' | 'auto_approved';
  defaultEffort: EffortLevel;
  quotaExceededAction: 'wait_same_pool' | 'prefer_independent_provider' | 'fallback_local_llm';
  autoResumeEnabled: boolean;
  retryLimit: number;
  unknownResetBackoff: 'exponential_jitter' | 'fixed_15m';
  globalConcurrency: number;
  defaultRepoConcurrency: number;
  allowExtraApiBilling: boolean;
  themeMode: ThemeModeSetting;
  density: 'compact' | 'standard';
  executionSandbox: 'workspace-write' | 'read-only';
  networkIsolation: 'disabled_by_default' | 'allow_approved_hosts';
  bindScope: 'loopback_only' | 'tailscale_vpn';
}

export interface AppFixtureState {
  isDemo: boolean;
  globalPaused: boolean;
  daemonConnected: boolean;
  lastSyncedAt: string;
  projects: ProjectItem[];
  issues: IssueItem[];
  sessions: SessionItem[];
  agents: AgentItem[];
  reviews: ReviewItem[];
  settings: AppSettings;
}
