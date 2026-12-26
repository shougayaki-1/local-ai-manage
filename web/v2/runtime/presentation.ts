import type { AttemptStatus, Freshness, ProjectStatus, RuntimeSnapshot, TaskStatus } from '../../../src/v2/runtime-status/contract.ts';

export const freshness: Record<Freshness, string> = {
  current: '最新', unknown: '不明', unavailable: '利用不能', unmeasured: '未計測',
  stale: '古い情報', reconciling: '照合待ち',
};
export const state: Record<TaskStatus['status'], string> = {
  queued: '待機中', reserved: '予約済み', running: '実行中', verifying: '検証中',
  approval_required: '承認待ち', publishing: '公開処理中', review: 'レビュー待ち',
  completed: '完了', quota_wait: '利用枠待ち', paused: '一時停止', blocked: '実行不可',
  failed: '失敗', reconcile_required: '照合待ち',
};
const reasons = new Map(Object.entries({
  quota_limited: '利用枠の回復待ち', parallel_slots: '同時実行の空き待ち', auth_error: '認証エラー',
  auth_expired: '認証期限切れ', dispatch_paused: '新規実行を一時停止中', pending: '処理待ち',
  safety: '安全上の制限', safety_block: '安全上の制限', copyright: '著作権上の制限',
  content_safety: '安全上の制限', copyright_filter: '著作権上の制限', unknown_agent_error: '原因不明のエラー',
  human_recovery: '手動復旧待ち', recovery_required: '復旧が必要', network_error: '通信エラー',
  authorization_denied: '承認なし', permission_denied: '権限なし', approval_required: '承認待ち',
  quota_wait: '利用枠待ち', capacity_unknown: '残量不明', capacity: '空きなし', billing_blocked: '課金上限',
  unmeasured: '未計測', stale: '古い情報', contention: '処理が競合', clock: '時刻の不整合',
  conflict: '証跡が矛盾', circuit_open: '実行を見合わせ中', observation_mismatch: '観測情報が不一致',
  topology: '共有枠の変更', reconciling: '照合待ち', occupied: 'ほかの処理が実行中', interrupted: '中断',
  context_limited: 'コンテキスト上限', machine_overloaded: '端末の高負荷', stale_observation: '古い観測情報',
  project_denied: 'プロジェクトの実行不可', launch_denied: '起動不可', route_denied: '実行設定が利用不能',
  machine_capacity: '端末の空き待ち', journal_pending: '報告の処理待ち',
  unknown: '不明', unavailable: '利用不能', reconcile_required: '照合待ち', quota_unknown: '利用枠が不明',
  disabled: '無効', cancelled: '中止', failed: '失敗',
}));
export function reason(value: string | null) {
  if (!value) return 'なし';
  return reasons.has(value) ? reasons.get(value) + ' (' + value + ')' : value;
}
const time = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23',
});
export function instant(at: number | null, missing = '未計測') {
  if (at === null) return missing;
  return Number.isFinite(new Date(at).valueOf()) ? time.format(at) : '不明';
}
export function identity(s: RuntimeSnapshot, task: TaskStatus) {
  const project = s.projects.find(p => p.id === task.projectId);
  const issue = project?.issues.find(i => i.id === task.issueId);
  const repository = project?.repository ?? project?.repositoryId ?? task.projectId;
  const heading = issue?.number != null ? '#' + issue.number : task.issueId;
  return { project, issue, repository, heading, label: repository + ' ' + heading };
}

// A catalog proposal can be blocked before there is an Attempt. Its Domain
// status is still "queued"; the observed hold reason is independent of it.
type Waiting = Pick<TaskStatus, 'status' | 'waitReason' | 'recovery'>;
export const quotaWait = (t: Waiting) => t.status === 'quota_wait' ||
  t.status === 'queued' && (t.waitReason === 'quota_wait' || t.waitReason === 'quota_limited');
export const reconciling = (t: Waiting) => t.status === 'reconcile_required' ||
  t.recovery === 'reconciling' || t.waitReason === 'reconciling';
export const poolWindow = (value: string | null) => {
  if (!value) return '期間不明';
  if (value === 'week' || value === 'weekly') return '週間枠';
  if (value === 'short') return '短期枠';
  if (value === 'daily' || value === 'day') return '日次枠';
  return value;
};

// A released *launch* is a consumed, still-occupied permission. Only a
// cleared ownership run leaves the Gate idle. By contrast the reservation
// belongs to the Domain, where "released" does mean it has been freed.
export const gateState: Record<ProjectStatus['gate'], string> = {
  idle: '予約なし', reserved: '予約中（占有中）', released: '起動許可済み（占有中）', reconciling: '照合待ち',
};
export const reserveState: Record<AttemptStatus['reservation'], string> = {
  reserved: '予約済み', launching: '起動中', active: '使用中', reconciling: '照合待ち', released: '解放済み',
};
export const agentName = { codex: 'Codex', claude_code: 'Claude Code', antigravity: 'Antigravity', opencode: 'OpenCode', unknown: '不明' };
export const short = (id: string) => id.slice(0, 4) + '…' + id.slice(-8);
export const verification = { passed: '合格', failed: '失敗', blocked: '検証不可', unmeasured: '未計測', stale: '古い情報' };
export const approval = { pending: '承認待ち', granted: '承認済み', rejected: '却下', revoked: '承認取消', stale: '承認の再確認が必要', unmeasured: '未計測' };

export function sessionTasks(s: RuntimeSnapshot, query: string, status: string) {
  const terms = query.trim().toLocaleLowerCase('ja-JP').split(/\s+/u).filter(Boolean);
  return s.tasks.filter(task => {
    const session = task.attempt?.session;
    if (!session || (status && task.status !== status)) return false;
    if (!terms.length) return true;
    const { issue, label } = identity(s, task);
    const route = task.attempt?.effectiveRoute;
    const fields = [label, issue?.title, session.id, short(session.id), state[task.status],
      route?.model, route?.effort, task.stopReason || task.waitReason ? reason(task.stopReason ?? task.waitReason) : ''].join(' ').toLocaleLowerCase('ja-JP');
    return terms.every(term => fields.includes(term));
  });
}
