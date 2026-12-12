import type {
  AgentItem,
  IssueState,
  NavSection,
  ReviewItem,
  VerificationPolicy,
  WorkflowStage,
} from '../types/v2.ts';

export const NAV_ITEMS: { id: NavSection; label: string }[] = [
  { id: 'dashboard', label: 'ダッシュボード' },
  { id: 'projects', label: 'プロジェクト' },
  { id: 'issues', label: 'Issue' },
  { id: 'sessions', label: 'セッション' },
  { id: 'agents', label: 'エージェント' },
  { id: 'reviews', label: 'レビュー' },
  { id: 'settings', label: '設定' },
];

export const ISSUE_STATE_LABELS: Record<IssueState, string> = {
  queued: '待機中',
  running: '実行中',
  rate_limited: '利用上限',
  paused: '一時停止',
  approval_required: '承認待ち',
  failed: '失敗',
  review: 'レビュー待ち',
  completed: '完了',
  blocked: 'ブロック中',
  unknown: '不明',
};

export const WORKFLOW_STAGE_LABELS: Record<WorkflowStage, string> = {
  prepare: '準備',
  implement: '実装',
  verify: '検証',
  publish: 'PR作成',
};

export const VERIFICATION_POLICY_LABELS: Record<VerificationPolicy, string> = {
  manual: '手動承認',
  'local-automatic': 'ローカル自動検証',
};

export const AGENT_AUTH_LABELS: Record<AgentItem['authStatus'], string> = {
  authenticated: '認証済み',
  unauthenticated: '未認証',
  limited: '一部制限',
  not_required: '認証不要',
  unknown: '不明',
};

export const AGENT_RUNTIME_LABELS: Record<AgentItem['runtimeStatus'], string> = {
  running: '実行中',
  idle: '待機中',
  rate_limited: '利用上限',
  disconnected: '未接続',
  unknown: '不明',
};

export const REVIEW_STATUS_LABELS: Record<ReviewItem['status'], string> = {
  pending: 'レビュー待ち',
  approved: '承認済み',
  rejected: '却下',
  changes_requested: '修正依頼中',
};

export const APPROVAL_CATEGORY_LABELS: Record<string, string> = {
  db: 'DB / スキーマ',
  auth: '認証',
  permission: '権限',
  tenant: 'テナント境界',
  security: 'セキュリティ',
  retention: 'データ保持',
  manual_e2e: '手動E2E',
  local_verification: 'ローカル検証',
  ui: 'UI変更',
};

export const UI_TEXT = {
  appName: 'Local AI Manage',
  demoBanner: 'デモデータを表示中です。操作はこの画面でのみ反映されます。',
  globalPause: '全体を一時停止',
  globalResume: '全体を再開',
  pausedState: '新規実行を停止中',
  activeState: 'デモ接続済み',
} as const;

const dateTimeFormatter = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

const timeOnlyFormatter = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  hour: '2-digit',
  minute: '2-digit',
});

export function formatDateTimeJst(iso: string | null): string {
  if (!iso) return '未取得';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '不明';
  return dateTimeFormatter.format(d);
}

export function formatTimeJst(iso: string | null): string {
  if (!iso) return '不明';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '不明';
  return timeOnlyFormatter.format(d);
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}秒`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}分${secs > 0 ? `${secs}秒` : ''}`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}時間${remMins}分`;
}
