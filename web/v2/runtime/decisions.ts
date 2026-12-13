import type { ActionMenu, IssueAdvice, NextStep } from '../../../src/v2/runtime-status/actions-contract.ts';
import type { ReviewStatus, RuntimeSnapshot, TaskStatus } from '../../../src/v2/runtime-status/contract.ts';
import { identity, reason, state, verification } from './presentation.ts';
import { blocked, reviewEvidence } from './validate-operations.ts';

export type Detail = { kind: 'task' | 'agent' | 'account' | 'quota' | 'issue' | 'project' | 'review'; id: string };
export type Select = (item: Detail) => void;
export const priorityNames = { 1: '高', 2: '標準', 3: '低' } as const;
export const sources = { project: 'プロジェクト既定', issue: '個別設定', unknown: '設定元不明' };
export const nextAction: Record<NextStep, string> = {
  launch_issue: '実行設定を確認', queue: '開発を依頼', configure: '実行設定を選ぶ', resume_project: '再開を検討', enable_project: '有効化を検討',
  progress: '進捗を確認', quota_wait: '利用枠を確認', auth_error: '認証状況を確認', reconcile: '終了状態を再照合',
  native_resume: '再開方法を確認', verify: '差分を確認・検証', handoff: '修正を依頼', approve: '内容を確認して承認',
  request_changes: '指摘を確認', review_held: '保留中', changes_requested: '修正依頼済み',
  publish: '合成Draft PRを確認', published: '作成結果を確認', blocked: '停止理由を確認', waiting: '待機理由を確認', done: '成果を確認',
};
export function nextReason(a: IssueAdvice, t: TaskStatus) {
  const descriptions: Partial<Record<NextStep, string>> = {
    launch_issue: '待機列に追加済みです。実行設定を確認して合成実行を開始します。',
    queue: '現在の設定で待機列に追加できます。',
    configure: '実行に使うアカウントとモデルを選んでください。',
    resume_project: 'プロジェクトの新規実行が一時停止中です。',
    enable_project: 'プロジェクトが無効です。',
    quota_wait: '利用枠の回復待ちです。操作は不要です。',
    auth_error: '認証が有効でないため開始できません。',
    reconcile: t.attempt?.gateConfirmed && t.attempt.reservation === 'released' ? '実行は終了しました。差分の保存状態を照合してください。再実行はしません。'
      : t.status === 'reserved' ? '予約は保存済みですが、起動の記録がありません。照合が済むまで再実行や予約の解放はできません。'
        : '終了を確認できず、実行枠を保持しています。',
    native_resume: '中断したセッションを再開できます。',
    verify: '保存された変更に検証結果がありません。',
    handoff: '検証に失敗しました。変更内容を確認して修正を依頼できます。',
    request_changes: '検証に失敗しました。変更解説と指摘内容を確認してください。',
    review_held: '判断を保留しています。解除しても承認にはなりません。',
    changes_requested: '修正依頼を記録しました。自動で修正は始まりません。',
    approve: '検証と合成の独立レビューが済み、あなたの承認を待っています。',
    publish: t.status === 'publishing' ? '作成結果が未確認です。再作成せず照合してください。' : '承認済みの差分から合成Draft PRを作成できます。',
    published: '合成Draft PRを作成済みです。マージはできません。',
    done: '完了しました。',
  };
  const hold = t.stopReason ?? t.waitReason;
  return descriptions[a.next] ?? (hold ? reason(hold) : state[t.status]);
}
export function nextDetail(s: RuntimeSnapshot, a: IssueAdvice): Detail {
  if (a.next === 'reconcile') return { kind: 'task', id: a.taskId };
  if (a.next === 'enable_project' || a.next === 'resume_project') return { kind: 'project', id: a.projectId };
  if (a.next === 'queue' || a.next === 'launch_issue' || a.next === 'configure') return { kind: 'issue', id: a.issueId };
  if (a.next === 'auth_error' || a.next === 'quota_wait') {
    const r = s.projects.find(p => p.id === a.projectId)?.issues.find(i => i.id === a.issueId)?.route;
    if (a.next === 'auth_error' && s.accounts.some(account => account.id === r?.accountId)) return { kind: 'account', id: r!.accountId! };
    const pool = s.quota.find(q => q.status === 'limited' && r?.poolIds.includes(q.id));
    if (a.next === 'quota_wait' && pool) return { kind: 'quota', id: pool.id };
  }
  if (s.reviews.some(r => r.taskId === a.taskId)) return { kind: 'review', id: a.taskId };
  return { kind: 'task', id: a.taskId };
}

export function suggested(s: RuntimeSnapshot, menu: ActionMenu, a: IssueAdvice) {
  const option = menu.actions.find(o => o.id === a.optionId && o.projectId === a.projectId
    && (!o.issueId || o.issueId === a.issueId) && (!o.taskId || o.taskId === a.taskId));
  return option && !blocked(s, option, Date.now(), menu) ? option : undefined;
}

// The server, not a list of UI status strings, decides what requires intervention.
export function inboxRows(s: RuntimeSnapshot, menu: ActionMenu) {
  const order: Partial<Record<NextStep, number>> = { approve: 0, verify: 1, handoff: 2, publish: 3, reconcile: 4 };
  if (s.readOnly || menu.cursor !== s.cursor) return [];
  return (menu.advice ?? []).flatMap(a => {
    const task = s.tasks.find(t => t.id === a.taskId && t.projectId === a.projectId && t.issueId === a.issueId);
    if (!task || !a.human || a.next === 'quota_wait' || a.next === 'waiting') return [];
    return [{ ...identity(s, task), task, advice: a, option: suggested(s, menu, a), detail: nextDetail(s, a) }];
  }).sort((a, b) => (order[a.advice.next] ?? 5) - (order[b.advice.next] ?? 5));
}

export type Step = { name: string; text: string; tone: 'done' | 'now' | 'pending' | 'blocked' };
export function reviewPath(s: RuntimeSnapshot, menu: ActionMenu, r: ReviewStatus, seen: boolean): Step[] {
  const a = menu.advice?.find(x => x.taskId === r.taskId);
  const independent = reviewEvidence(r, a, s.observedAt);
  const task = s.tasks.find(t => t.id === r.taskId);
  const published = !!r.draftPrId;
  const ready = a && suggested(s, menu, a);
  const valid = r.approval === 'granted' && r.approvalExpiresAt !== null && r.approvalExpiresAt > s.observedAt;
  const checked = seen || valid || published;
  const failed = ['failed', 'blocked', 'stale'].includes(r.verification);
  return [
    { name: '差分', text: !r.diff ? '未取得' : checked ? '確認済み' : '内容を確認', tone: !r.diff ? 'blocked' : checked ? 'done' : 'now' },
    { name: '検証', text: ready?.kind === 'verify' ? '実行可能' : verification[r.verification],
      tone: r.verification === 'passed' ? 'done' : ready?.kind === 'verify' ? 'now' : failed ? 'blocked' : 'pending' },
    { name: '独立レビュー', text: independent ? (independent.verdict === 'accepted' ? '合格（合成）' : '要修正')
      : a?.independent ? '再確認が必要' : failed ? '実施不可' : '未実施',
    tone: independent?.verdict === 'accepted' ? 'done' : independent || failed || a?.independent ? 'blocked' : 'pending' },
    { name: '承認', text: r.disposition === 'held' ? '保留中' : r.disposition === 'changes_requested' ? '修正依頼済み' : valid ? '承認済み' : ready?.kind === 'approve' ? seen ? '承認可能' : '確認待ち'
      : r.approval === 'stale' || r.approval === 'revoked' || r.approval === 'granted' ? '再承認が必要' : failed ? '承認不可' : '未実施',
    tone: r.disposition ? 'blocked' : valid ? 'done' : ready?.kind === 'approve' ? 'now' : failed || r.approval === 'revoked' ? 'blocked' : 'pending' },
    { name: '合成Draft PR', text: published ? '作成済み' : task?.status === 'publishing' ? '結果未確認'
      : ready?.kind === 'publish' ? '作成可能' : '未実施',
    tone: published ? 'done' : ready?.kind === 'publish' ? 'now' : 'pending' },
    { name: 'マージ承認', text: '利用不可', tone: 'blocked' },
  ];
}
