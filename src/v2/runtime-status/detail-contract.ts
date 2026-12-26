// Browser-safe, fixed vocabulary. A response is useful only for its exact frame.
import { sameBriefTarget, type ArticleId } from './brief-catalog.ts';
import type { ReviewStatus, RuntimeSnapshot, SessionEvent } from './contract.ts';
import { cursorPattern } from './decode.ts';

export const detailLimit = 32;
export const detailPath = '/api/v2/history/detail';
export const detailHeader = 'x-preview-detail';
export const detailBytes = 16 * 1024;
export type DetailRequest = {
  cursor: string; projectId: string; taskId: string; attemptId: string; accountId: string;
  sessionId: string; checkpointId: string | null; digest: string | null;
};
export type DetailView = DetailRequest & {
  conversation: 'unavailable' | 'omitted'; tools: 'unavailable' | 'omitted'; omitted: number;
  events: (SessionEvent & { summary: string })[];
  verification: { status: ReviewStatus['verification']; summary: string; copyTarget?: ArticleId; log: 'unavailable' | 'omitted' };
};

export const summaries = {
  session: { active: 'セッションの開始を記録しました。' },
  progress: { omitted: '進捗を記録しました。本文は省略しています。',
    item: '項目の処理完了を記録しました。内容は省略しています。', open: '合成 OpenCode の進捗を記録しました。' },
  quota: { available: '観測時点で利用枠あり', limited: '観測時点で利用制限あり',
    unavailable: '観測時点で利用不可', unknown: '観測時点の利用枠は不明' },
  complete: { candidate: '変更候補を報告しました。', interrupted: '中断を報告しました。', unknown: '終了結果は不明です。',
    failed: '失敗を報告しました。詳細は省略しています。', quota_limited: '利用枠の制限で失敗しました。',
    content_safety: '安全性の制限で失敗しました。', copyright_filter: '著作権の制限で失敗しました。',
    unknown_agent_error: '原因不明のエラーで失敗しました。', network_error: '通信エラーで失敗しました。',
    auth_error: '認証エラーで失敗しました。', billing_blocked: '課金の制限で失敗しました。',
    context_limited: 'コンテキストの制限で失敗しました。', machine_overloaded: 'マシンの過負荷で失敗しました。',
    permission_denied: '権限不足で失敗しました。' },
  verification: { passed: '対象差分の検証に合格しました。', failed: '対象差分の検証に失敗しました。',
    blocked: '検証は保留されています。', unmeasured: '検証結果を取得していません。', stale: '現在の差分に有効な検証結果がありません。' },
} as const;
for (const group of Object.values(summaries)) Object.freeze(group);
Object.freeze(summaries);

function check(ok: unknown): asserts ok { if (!ok) throw Error('detail_unavailable'); }
function fields(value: unknown, names: string) {
  const keys = names.split(' ');
  check(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      return d?.enumerable && Object.hasOwn(d, 'value');
    }));
}
const ids = 'cursor projectId taskId attemptId accountId sessionId checkpointId digest';
const uuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);

export function decodeDetailRequest(value: unknown): DetailRequest {
  fields(value, ids);
  const r = value as DetailRequest;
  check(typeof r.cursor === 'string' && cursorPattern.test(r.cursor)
    && [r.projectId, r.taskId, r.attemptId, r.accountId, r.sessionId].every(uuid)
    && (r.checkpointId === null ? r.digest === null : uuid(r.checkpointId)
      && typeof r.digest === 'string' && /^sha256:(?:[a-f0-9]{64}|candidate)$/.test(r.digest)));
  return { ...r };
}

export function detailRequest(frame: RuntimeSnapshot, taskId: string): DetailRequest {
  const task = frame.tasks.find(t => t.id === taskId);
  const a = task?.attempt;
  const review = frame.reviews.find(r => r.taskId === taskId);
  check(frame.source === 'synthetic' && task && a?.session && a.session.history !== null && a.route.accountId
    && frame.projects.some(p => p.id === task.projectId && p.issues.some(i => i.id === task.issueId))
    && frame.accounts.some(account => account.id === a.route.accountId && account.providerId === a.route.providerId)
    && (review?.checkpointId ?? null) === task.checkpointId);
  return decodeDetailRequest({ cursor: frame.cursor, projectId: task.projectId, taskId, attemptId: a.id,
    accountId: a.route.accountId, sessionId: a.session.id, checkpointId: task.checkpointId, digest: review?.diff?.digest ?? null });
}

// This is an extra projection of an authenticated review fact, never a
// substitute for the stored verdict or a permission to approve the change.
export function copyTarget(frame: RuntimeSnapshot, taskId: string) {
  const task = frame.tasks.find(t => t.id === taskId);
  const project = frame.projects.find(p => p.id === task?.projectId);
  const review = frame.reviews.find(r => r.taskId === taskId);
  return !frame.readOnly && task && project && review?.brief?.status === 'verified'
    && sameBriefTarget(project, task, review, frame.observedAt) ? review.brief.id : undefined;
}

export function decodeDetail(value: unknown, request: DetailRequest, frame: RuntimeSnapshot, omitCopyTarget = false): DetailView {
  fields(value, ids + ' conversation tools omitted events verification');
  const v = value as DetailView;
  const r = detailRequest(frame, decodeDetailRequest(request).taskId);
  for (const k of Object.keys(r) as (keyof DetailRequest)[]) check(r[k] === request[k] && v[k] === r[k]);
  const task = frame.tasks.find(t => t.id === r.taskId)!;
  const attempt = task.attempt!;
  const session = attempt.session!;
  const agent = frame.agents.find(a => a.id === attempt.route.agentId)?.kind;
  const status = frame.reviews.find(row => row.taskId === r.taskId)?.verification ?? 'unmeasured';
  const extra = v.verification && Object.hasOwn(v.verification, 'copyTarget');
  fields(v.verification, 'status summary log' + (extra ? ' copyTarget' : ''));
  if (extra && !omitCopyTarget) check(v.verification.copyTarget && v.verification.copyTarget === copyTarget(frame, task.id));
  check(v.verification.status === status && Object.hasOwn(summaries.verification, status)
    && v.verification.summary === summaries.verification[status] && v.verification.log === 'unavailable'
    && v.conversation === 'unavailable' && v.tools === 'unavailable');
  check(Array.isArray(v.events) && Object.getPrototypeOf(v.events) === Array.prototype && v.events.length === Math.min(detailLimit, session.lastSequence)
    && v.omitted === session.lastSequence - v.events.length && Reflect.ownKeys(v.events).length === v.events.length + 1);
  const events: DetailView['events'] = [];
  for (let i = 0; i < v.events.length; ++i) {
    const d = Object.getOwnPropertyDescriptor(v.events, i);
    check(d?.enumerable && Object.hasOwn(d, 'value'));
    const row = v.events[i];
    fields(row, 'kind sequence occurredAt summary');
    const { kind, sequence, occurredAt, summary } = row!;
    check((kind === 'session' || kind === 'progress' || kind === 'quota' || kind === 'complete')
      && sequence === v.omitted + i + 1 && Number.isSafeInteger(occurredAt) && occurredAt >= 0 && occurredAt <= frame.observedAt
      && (kind !== 'complete' || sequence === session.lastSequence)
      && Object.values<string>(summaries[kind]).includes(summary));
    if (kind === 'progress') {
      check(summary === summaries.progress.omitted || agent === 'codex' && summary === summaries.progress.item
        || agent === 'opencode' && summary === summaries.progress.open);
    }
    if (kind === 'complete') {
      const key = task.stopReason ?? 'candidate';
      const failure = key !== 'candidate' && key !== 'interrupted' && key !== 'unknown';
      check(Object.hasOwn(summaries.complete, key)
        && (summary === summaries.complete[key as keyof typeof summaries.complete]
          || failure && summary === summaries.complete.failed));
      check(attempt.status === 'reconcile_required' || attempt.status === (failure ? 'failed'
        : key === 'candidate' ? 'succeeded' : 'interrupted'));
    }
    const known = session.history?.find(h => h.sequence === sequence);
    check(!known || known.kind === kind && known.occurredAt === occurredAt);
    events.push({ kind, sequence, occurredAt, summary });
  }
  // The compact frame can omit the header suffix, but its totals and
  // completion projection are still authoritative.
  const progress = events.filter(event => event.kind === 'progress').length;
  check(progress <= session.progressEvents && session.progressEvents <= progress + v.omitted);
  if (task.stopReason !== null || ['succeeded', 'failed', 'interrupted'].includes(attempt.status))
    check(events.at(-1)?.kind === 'complete');
  return { ...r, conversation: 'unavailable', tools: 'unavailable', omitted: v.omitted, events,
    verification: { status, summary: summaries.verification[status], log: 'unavailable',
      ...extra && !omitCopyTarget && { copyTarget: v.verification.copyTarget } } };
}
