import type { ActionKind, ActionOption, ActionReason } from '../../../src/v2/runtime-status/actions-contract.ts';
import type { TaskStatus } from '../../../src/v2/runtime-status/contract.ts';

export const operationLabel: Record<ActionKind, string> = {
  register_project: 'プロジェクトを登録',
  fetch_issues: 'Issueを取得',
  enqueue_issue: '待機列に追加',
  launch_issue: 'この設定で合成実行',
  queue: '待機列に追加',
  set_priority: '優先度を変更',
  select_project_route: 'プロジェクトの既定値に設定',
  select_issue_route: 'このIssueに設定',
  pause: '新規実行を一時停止',
  resume: '新規実行を再開',
  disable: 'プロジェクトを無効にする',
  enable: 'プロジェクトを有効にする',
  cancel: '実行を中止',
  native_resume: '同じセッションで再開',
  handoff: '新しいセッションに引き継ぐ',
  reconcile: '終了状態を再照合',
  verify: 'この差分を検証',
  hold_review: '保留',
  release_review: '保留を解除',
  request_changes: '修正を依頼',
  withdraw_changes: '修正依頼を取り下げる',
  approve: 'この差分を承認',
  publish: '合成Draft PRを作成',
};
export function controlLabel(option: ActionOption, tasks: readonly Pick<TaskStatus, 'id' | 'status'>[]) {
  if (option.kind === 'reconcile' && option.available) {
    const task = tasks.find(t => t.id === option.taskId);
    if (task?.status === 'verifying') return '差分の保存を再照合';
    if (task?.status === 'reserved') return '予約と起動記録を照合';
  }
  if (option.kind === 'publish' && option.available
    && tasks.some(t => t.id === option.taskId && t.status === 'publishing')) return '合成Draft PRの結果を照合';
  return operationLabel[option.kind];
}
export function draftLabels(status: TaskStatus['status'], draftPrId: string | null) {
  if (draftPrId) return { summary: '合成Draft PR作成済み', detail: draftPrId };
  if (status === 'publishing') return { summary: '合成Draft PRの作成結果は未確認', detail: '作成結果は未確認' };
  return { summary: '未公開', detail: '未作成' };
}
export const operationReason: Record<ActionReason, string> = {
  invalid: '操作の内容を確認できません。',
  forbidden: 'この操作を行う権限がありません。',
  busy: '別の操作を処理中です。',
  stale: '対象の状態が変わりました。最新の内容を確認してください。',
  unsupported: 'この経路は合成環境では利用できません。',
  dispatch_paused: '新規実行を一時停止しています。',
  disabled: 'プロジェクトが無効です。',
  occupied: '同じリポジトリで別の処理が続いています。',
  auth_error: 'アカウントの認証が必要です。',
  quota_wait: '利用枠の回復を待っています。',
  billing_blocked: '課金制限を確認するまで実行できません。',
  reconciling: '前の処理を照合しています。',
  route_denied: 'この実行設定は利用できません。',
  evidence_required: '再開や処理の確定に必要な記録がそろっていません。',
  verification_required: '現在の差分で検証に合格する必要があります。',
  review_required: 'この差分の有効な独立レビュー記録が必要です。',
  approval_required: '現在の差分の承認が必要です。',
  decision_pending: '保留中または修正依頼済みです。',
  approval_expired: '承認の期限が切れました。差分を再確認してください。',
  already_selected: '現在の設定です。',
  already_complete: 'この処理は完了しています。',
  storage_unknown: '保存結果を確認できません。再送せず、状態を確認してください。',
  publication_unknown: '作成結果は未確認です。画面を更新し、「合成Draft PRの結果を照合」が使える場合は選んでください。',
};
export const appliedLabel: Record<ActionKind, string> = {
  register_project: '合成プロジェクトを登録しました。次にIssueを取得できます。',
  fetch_issues: '合成のIssueを取得しました。Issue一覧で対象を選んでください。',
  enqueue_issue: '待機列に追加しました。実行設定を確認してください。',
  launch_issue: '合成実行の結果を保存しました。ダッシュボードで確認できます。',
  set_priority: '実行前の優先度を保存しました。',
  queue: '待機列への追加を受け付けました。',
  select_project_route: 'プロジェクトの既定値を保存しました。',
  select_issue_route: 'Issueの実行設定を保存しました。',
  pause: '新規実行を一時停止しました。',
  resume: '新規実行を再開しました。',
  disable: 'プロジェクトを無効にしました。',
  enable: 'プロジェクトを有効にしました。',
  cancel: '中止の要求を受け付けました。',
  native_resume: '同じセッションでの再開を受け付けました。',
  handoff: '引き継ぎを受け付けました。',
  reconcile: '終了状態を再照合しました。',
  verify: '検証結果を保存しました。',
  hold_review: '判断を保留しました。承認はしていません。',
  release_review: '保留を解除しました。内容をもう一度確認してください。',
  request_changes: '修正依頼を記録しました。新しい実行は始めていません。',
  withdraw_changes: '修正依頼を取り下げました。内容をもう一度確認してください。',
  approve: 'この変更を承認しました。マージは行いません。',
  publish: '合成Draft PRの作成を確認しました。GitHubには送信していません。',
};
