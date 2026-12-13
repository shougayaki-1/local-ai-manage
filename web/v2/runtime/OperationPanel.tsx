import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, Checkbox, FormControlLabel, FormLabel, Radio, RadioGroup, Stack, Typography,
} from '@mui/material';
import type { ReviewStatus, RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import { reviewActions, type ActionKind, type ActionOption, type ReviewDiff } from '../../../src/v2/runtime-status/actions-contract.ts';
import { exactDiff } from '../../../src/v2/runtime-status/decode-actions.ts';
import type { createOperations, ControlView } from './operations.ts';
import { blocked, reviewEvidence } from './validate-operations.ts';
import { controlLabel, operationLabel, operationReason } from './operation-labels.ts';
import { nextAction, nextDetail, nextReason, priorityNames, reviewPath, sources, suggested, type Select, type Step } from './decisions.ts';
import { BriefDetails, ReviewBrief } from './ReviewBrief.tsx';
import type { CheckedArticle } from './review-materials.ts';
import { agentName, approval, instant, short, state, verification } from './presentation.ts';

export type Operator = ReturnType<typeof createOperations>;
type Environment = { s: RuntimeSnapshot; operator: Operator; operation: ControlView };
export const OperationContext = createContext<Environment | null>(null);
export function useOperations() {
  const value = useContext(OperationContext);
  if (!value) throw Error('missing_operation_context');
  return value;
}
type Target = { kind: string; id: string };

export function OperationNotice() {
  const { s, operation, operator } = useOperations();
  const { notice, stage } = operation;
  const alert = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Submitting removes the focused control. Keep Escape/Tab inside
    // the detail dialog rather than dropping focus onto the document.
    const node = alert.current;
    if (node && (node.closest('[role="dialog"]') || document.activeElement === document.body)
      && notice && (stage === 'ready' || stage === 'unavailable')) {
      node.focus({ preventScroll: true });
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [notice, stage]);
  if (s.readOnly || stage === 'hidden' || operation.batch?.running) return null;
  if (stage === 'sending') return <Alert role="status" severity="info">操作を送信中です。</Alert>;
  if (stage === 'confirming') return <Alert role="status" severity="info">保存された状態を照合しています。</Alert>;
  if (!notice) return null;
  return <Alert ref={alert} tabIndex={-1} role={notice.severity === 'success' ? 'status' : 'alert'} severity={notice.severity}
    onClose={stage === 'unavailable' ? undefined : operator.dismiss} closeText="通知を閉じる">{notice.subject && <strong>{notice.subject}： </strong>}{notice.message}</Alert>;
}

const confirms: Partial<Record<ActionKind, [string, string]>> = {
  cancel: ['この実行に中止を要求します。終了状態を確認するまでは予約が残ります。', '中止を確定'],
  disable: ['このプロジェクトからの新しい実行を無効にします。', '無効にする'],
  handoff: ['現在の記録を引き継ぎます。新しい実行が始められるかはサーバーで再確認します。', '引き継ぎを確定'],
};
const danger = (kind: ActionKind) => kind === 'cancel' || kind === 'disable';

function Control({ option, reviewed }: { option: ActionOption; reviewed: boolean }) {
  const { s, operator, operation } = useOperations();
  const [confirming, setConfirming] = useState(false);
  const why = blocked(s, option, Date.now(), operation.menu);
  const lock = why !== null || option.kind === 'approve' && !reviewed;
  const confirmation = confirms[option.kind];
  const secondary = option.kind === 'hold_review' || option.kind === 'request_changes' || option.kind === 'withdraw_changes';
  const submit = () => { if (!lock) void operator.send(option); };
  if (confirmation && confirming && !lock) return <div className="confirm">
    <span>{confirmation[0]}</span>
    <div className="inline-actions">
      <Button autoFocus onClick={() => setConfirming(false)}>やめる</Button>
      <Button color={danger(option.kind) ? 'error' : 'primary'} variant="contained" onClick={submit}>{confirmation[1]}</Button>
    </div>
  </div>;
  return <div className="operation-button">
    <Button color={danger(option.kind) ? 'error' : 'primary'} variant={danger(option.kind) || lock || secondary ? 'outlined' : 'contained'}
      disabled={lock} onClick={confirmation ? () => setConfirming(true) : submit}>
      {controlLabel(option, s.tasks)}
    </Button>
    {why && <small>{operationReason[why]}</small>}
  </div>;
}

function Choice({ options }: { options: ActionOption[] }) {
  const { s, operator } = useOperations();
  const [id, pick] = useState('');
  const chosen = options.find(o => o.id === id);
  const label = options[0]?.kind === 'select_project_route' ? 'プロジェクトの既定値' : 'Issueごとの実行設定';
  return <div className="chooser">
    <FormLabel component="div">{label}</FormLabel>
    <RadioGroup aria-label={label} value={id} onChange={(_, value) => pick(value)}>
      {options.map(o => {
        const r = o.route!;
        const account = s.accounts.find(a => a.id === r.accountId);
        const agent = s.agents.find(a => a.id === r.agentId);
        const why = blocked(s, o);
        const name = account?.alias ?? (r.accountId ? short(r.accountId) : '未指定');
        const tool = agent ? agentName[agent.kind] + ' ' + short(r.agentId) : short(r.agentId);
        return <FormControlLabel key={o.id} value={o.id} control={<Radio size="small" />} disabled={!!why}
          label={<span className="choice-label"><strong>アカウント：{name}<span className="agent-choice">エージェント：{tool}</span></strong>
            <span>モデル：<code>{r.model}</code> · 推論強度：<code>{r.effort}</code></span>
            {why && <small>{operationReason[why]}</small>}</span>} />;
      })}
    </RadioGroup>
    <Button variant="outlined" disabled={!chosen || !!blocked(s, chosen)} onClick={() => { if (chosen) void operator.send(chosen); }}>
      {operationLabel[options[0]!.kind]}
    </Button>
  </div>;
}

function Changes({ diff }: { diff: ReviewDiff }) {
  return <Box>
    <Typography component="h3">保存済みの差分</Typography>
    <pre aria-label="保存済みの差分" className="saved-diff" tabIndex={0}><code>
      {diff.body.split('\n').map((line, i, lines) => {
        const kind = line.startsWith('+++') || line.startsWith('---') ? 'header'
          : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : undefined;
        return <span key={i} className={kind}>{line}{i + 1 < lines.length ? '\n' : ''}</span>;
      })}
    </code></pre>
    <small>HEAD：<code>{diff.head}</code></small>
  </Box>;
}

function matches(target: Target, o: ActionOption) {
  if (target.kind === 'project') return o.projectId === target.id && o.issueId === null;
  if (target.kind === 'issue') return o.issueId === target.id && (['queue', 'select_issue_route', 'enqueue_issue', 'launch_issue'].includes(o.kind));
  if (target.kind === 'review') return o.taskId === target.id && reviewActions.some(kind => kind === o.kind);
  return o.taskId === target.id && ['cancel', 'native_resume', 'handoff', 'reconcile'].includes(o.kind);
}

function Path({ steps, label }: { steps: Step[]; label: string }) {
  return <ol className="decision-path" aria-label={label}>{steps.map((step, index) =>
    <li key={step.name} data-tone={step.tone}>
      <span>{index + 1}. {step.name}</span><strong>{step.text}</strong>
    </li>)}</ol>;
}

export function IssueProgress({ issueId, select }: { issueId: string; select: Select }) {
  const { s, operation } = useOperations();
  const menu = operation.menu;
  const a = menu?.advice?.find(x => x.issueId === issueId);
  const task = s.tasks.find(t => t.id === a?.taskId);
  if (!menu || !a || !task || menu.cursor !== s.cursor || operation.batch?.running) return null;
  const r = s.reviews.find(r => r.taskId === task.id);
  const path: Step[] = r ? reviewPath(s, menu, r, false).slice(1) : [
    ...['検証', '独立レビュー', '承認', '合成Draft PR'].map(name => ({ name, text: '未計測', tone: 'pending' as const })),
    { name: 'マージ承認', text: '利用不可', tone: 'blocked' },
  ];
  const impl = task.attempt;
  const target = nextDetail(s, a);
  const issue = s.projects.find(p => p.id === a.projectId)?.issues.find(i => i.id === issueId);
  const steps: Step[] = [
    a.next === 'launch_issue' && suggested(s, menu, a) ? { name: '依存関係', text: '合成条件を確認済み', tone: 'done' }
      : { name: '依存関係', text: '未接続', tone: 'blocked' },
    { name: '実装', text: impl?.status === 'succeeded' && impl.stage !== 'plan' ? '完了' : !impl ? '未着手' : state[task.status],
      tone: impl?.status === 'succeeded' && impl.stage !== 'plan' ? 'done' : !impl ? 'pending' : 'now' },
    ...path,
  ];
  return <Stack spacing={1} sx={{ alignItems: "flex-start" }}>
    <Typography component="h3">{issue?.title ?? "Issue"} · 次の操作：{nextAction[a.next]}</Typography>
    <Typography variant="body2">{nextReason(a, task)}</Typography>
    {target.kind !== 'issue' && <Button variant="contained" onClick={() => select(target)}>{nextAction[a.next]}</Button>}
    <Path steps={steps} label="Issueの進捗" />
    <Typography variant="body2" color="text.secondary">
      {sources[a.routeSource]}{a.priority && ' · 優先度：' + priorityNames[a.priority]}
    </Typography>
  </Stack>;
}

function ReviewProgress({ review, seen, diff, checked }: {
  review: ReviewStatus; seen: boolean; diff: ReviewDiff; checked?: CheckedArticle;
}) {
  const { s, operation } = useOperations();
  const menu = operation.menu!;
  const facts = menu.advice?.find(a => a.taskId === review.taskId);
  const proof = reviewEvidence(review, facts, Math.max(s.observedAt, Date.now()));
  return <>
    <ReviewBrief review={review} checked={checked} />
    <Path steps={reviewPath(s, menu, review, seen)} label="レビューの手順" />
    <Typography className="review-summary" variant="body2" sx={{ fontWeight: 650 }}>検証：{verification[review.verification]} · {review.approval === 'unmeasured' ? '承認：未計測' : approval[review.approval]}</Typography>
    <details className="review-evidence">
      <summary>コード差分と検証記録を見る{checked && '（任意）'}</summary>
      <Changes diff={diff} />
      <small>比較元：<code>{diff.base}</code></small>
      <small>差分の照合値：<code>{diff.digest}</code></small>
      {proof && <>
      <small>合成の独立レビュー記録：{proof.verdict === 'accepted' ? '合格' : '要修正'}</small>
      <small>照合元：{proof.source}</small>
      <small>対象：<code>{proof.head}</code></small>
      <small>Checkpoint：<code>{proof.checkpointId}</code></small>
      <small>検証ID：<code>{proof.verificationId}</code></small>
      <small>有効期限：{instant(proof.validUntil)} JST</small>
      <small>試験範囲：artifact-integrity は差分と変更前後の内容、copy-check は指定の文言との一致を確認します。</small>
      </>}
      {checked && <BriefDetails checked={checked} />}
    </details>
  </>;
}

function BoundOptions({ options, target }: { options: ActionOption[]; target: Target }) {
  const { s, operation, operator } = useOperations();
  const [reviewed, setReviewed] = useState(false);
  const launch = options.find(o => o.kind === 'launch_issue')?.route;
  const routes = options.filter(o => o.kind === 'select_project_route' || o.kind === 'select_issue_route');
  const priorities = operation.menu!.actions.filter(o => target.kind === 'issue' && o.issueId === target.id && o.kind === 'set_priority');
  const items = options.filter(o => !routes.includes(o));
  const visible = items.filter(o => o.reason !== 'already_complete');
  const evidence = items.find(o => o.diff);
  const diff = evidence && exactDiff(s, evidence);
  const consent = items.some(o => o.kind === 'approve' && !blocked(s, o, Date.now(), operation.menu));
  const review = target.kind === 'review' ? s.reviews.find(r => r.taskId === target.id) : undefined;
  const article = review && operation.articles?.get(review.taskId);
  const checked = review?.brief?.status === 'verified' && review.brief.validUntil > Math.max(Date.now(), s.observedAt)
    && review.brief.contentHash === article?.contentHash ? article : undefined;
  const active = visible.filter(o => !blocked(s, o, Date.now(), operation.menu));
  const shown = review && active.length ? active : visible;
  return <Stack className="controls" spacing={1.25}>
    <Typography component="h3" className="operation-heading">合成環境の操作</Typography>
    {review && diff && <ReviewProgress review={review} seen={reviewed} diff={diff} checked={checked} />}
    {!review && diff && <Changes diff={diff} />}
    {launch && <Typography variant="body2">合成実行のみ · {s.accounts.find(a => a.id === launch.accountId)?.alias} / {
      agentName[s.agents.find(a => a.id === launch.agentId)?.kind ?? 'unknown']} / {launch.model} / {launch.effort}
    </Typography>}
    {review?.disposition && <Typography variant="body2" sx={{ fontWeight: 650 }}>
      {review.disposition === 'held' ? '保留中です。解除しても自動で承認されません。'
        : '修正依頼を記録済みです。依頼だけでは新しい実行は始まりません。'}
    </Typography>}
    {consent && checked && <small>上の解説と試験結果で判断できます。コードを開く必要はありません。</small>}
    {consent && diff && <FormControlLabel control={<Checkbox checked={reviewed} onChange={(_, value) => setReviewed(value)} />}
      label="この差分と検証結果を確認しました" />}
    {shown.length > 0 && <div className="inline-actions">
      {shown.map(o => <Control key={o.id} option={o} reviewed={reviewed} />)}
    </div>}
    {priorities.length > 0 && <div className="priority-picker" role="group" aria-label="優先度">
      <FormLabel>優先度</FormLabel>
      {priorities.map(o => <Button key={o.id} variant={o.reason === 'already_selected' ? 'outlined' : 'text'}
        aria-pressed={o.reason === 'already_selected'} disabled={!!blocked(s, o)}
        onClick={() => void operator.send(o)}>{priorityNames[o.priority!]}</Button>)}
    </div>}
    {routes.length > 0 && <Choice options={routes} />}
    {!visible.length && !routes.length && !priorities.length && <Typography variant="body2" color="text.secondary">
      {review?.draftPrId ? '合成Draft PRを作成済みです。' : 'この状態で利用できる操作はありません。'}
    </Typography>}
    {review && <small>{shown.some(o => o.kind === 'request_changes') && '修正依頼は記録のみです。'}承認はこの差分だけに適用され、GitHubへの送信やマージは行いません。</small>}
  </Stack>;
}

export function OperationPanel({ target }: { target: Target }) {
  const { s, operation } = useOperations();
  if (s.readOnly || !['project', 'issue', 'task', 'review'].includes(target.kind)) return null;
  if (operation.batch?.running) return <Typography variant="body2">一括操作の完了を待っています。</Typography>;
  if (operation.stage === 'unavailable') return <Typography variant="body2">操作は利用できません。状態を更新してください。</Typography>;
  if (operation.stage !== 'ready' || operation.menu?.cursor !== s.cursor) {
    return operation.stage === 'loading' ? <Typography role="status" variant="body2">利用できる操作を確認中です。</Typography> : null;
  }
  const items = operation.menu.actions.filter(o => matches(target, o));
  // A different revision invalidates local radio choices, confirmations
  // and the human's checkbox. A rerender can never carry approval forward.
  return <BoundOptions key={[target.kind, target.id, s.cursor, operation.menuVersion].join(':')} options={items} target={target} />;
}
