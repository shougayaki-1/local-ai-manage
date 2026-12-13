import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, Checkbox, FormControlLabel, FormLabel, Radio, RadioGroup, Stack, Typography,
} from '@mui/material';
import type { RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import type { ActionKind, ActionOption, ReviewDiff } from '../../../src/v2/runtime-status/actions-contract.ts';
import { exactDiff } from '../../../src/v2/runtime-status/decode-actions.ts';
import type { createOperations, ControlView } from './operations.ts';
import { blocked } from './validate-operations.ts';
import { controlLabel, operationLabel, operationReason } from './operation-labels.ts';
import { agentName, approval, short, verification } from './presentation.ts';

export type Operator = ReturnType<typeof createOperations>;
type Environment = { s: RuntimeSnapshot; operator: Operator; operation: ControlView };
export const OperationContext = createContext<Environment | null>(null);
function useOperations() {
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
    if (node?.closest('[role="dialog"]') && notice && (stage === 'ready' || stage === 'unavailable')) {
      node.focus({ preventScroll: true });
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [notice, stage]);
  if (s.readOnly || stage === 'hidden') return null;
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
  const { s, operator } = useOperations();
  const [confirming, setConfirming] = useState(false);
  const why = blocked(s, option);
  const lock = why !== null || option.kind === 'approve' && !reviewed;
  const confirmation = confirms[option.kind];
  const submit = () => { if (!lock) void operator.send(option); };
  if (confirmation && confirming && !lock) return <div className="confirm">
    <span>{confirmation[0]}</span>
    <div className="inline-actions">
      <Button autoFocus onClick={() => setConfirming(false)}>やめる</Button>
      <Button color={danger(option.kind) ? 'error' : 'primary'} variant="contained" onClick={submit}>{confirmation[1]}</Button>
    </div>
  </div>;
  return <div className="operation-button">
    <Button color={danger(option.kind) ? 'error' : 'primary'} variant={danger(option.kind) || lock ? 'outlined' : 'contained'}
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
  if (target.kind === 'issue') return o.issueId === target.id && (o.kind === 'queue' || o.kind === 'select_issue_route');
  if (target.kind === 'review') return o.taskId === target.id && ['verify', 'approve', 'publish', 'handoff'].includes(o.kind);
  return o.taskId === target.id && ['cancel', 'native_resume', 'handoff', 'reconcile'].includes(o.kind);
}

function BoundOptions({ options, target }: { options: ActionOption[]; target: Target }) {
  const { s } = useOperations();
  const [reviewed, setReviewed] = useState(false);
  const routes = options.filter(o => o.kind === 'select_project_route' || o.kind === 'select_issue_route');
  const items = options.filter(o => !routes.includes(o));
  const visible = items.filter(o => o.reason !== 'already_complete');
  const evidence = items.find(o => o.diff);
  const diff = evidence && exactDiff(s, evidence);
  const consent = items.some(o => o.kind === 'approve' && !blocked(s, o));
  const review = s.reviews.find(r => r.taskId === target.id);
  return <Stack className="controls" spacing={1.5}>
    <Typography component="h3">合成環境の操作</Typography>
    {routes.length > 0 && <Choice options={routes} />}
    {diff && <Changes diff={diff} />}
    {review && diff && <Typography variant="body2" sx={{ fontWeight: 650 }}>検証：{verification[review.verification]} · {review.approval === 'unmeasured' ? '承認：未計測' : approval[review.approval]}</Typography>}
    {consent && diff && <FormControlLabel control={<Checkbox checked={reviewed} onChange={(_, value) => setReviewed(value)} />}
      label="この差分と検証結果を確認しました" />}
    {visible.length > 0 && <div className="inline-actions">
      {visible.map(o => <Control key={o.id} option={o} reviewed={reviewed} />)}
    </div>}
    {!visible.length && !routes.length && <Typography variant="body2" color="text.secondary">
      {review?.draftPrId ? '合成Draft PRを作成済みです。' : 'この状態で利用できる操作はありません。'}
    </Typography>}
    {target.kind === 'review' && <Typography variant="body2" color="text.secondary">承認はこの差分だけに適用されます。GitHubへの送信やマージは行いません。</Typography>}
  </Stack>;
}

export function OperationPanel({ target }: { target: Target }) {
  const { s, operation } = useOperations();
  if (s.readOnly || !['project', 'issue', 'task', 'review'].includes(target.kind)) return null;
  if (operation.stage === 'unavailable') return <Typography variant="body2">操作は利用できません。状態を更新してください。</Typography>;
  if (operation.stage !== 'ready' || operation.menu?.cursor !== s.cursor) {
    return operation.stage === 'loading' ? <Typography role="status" variant="body2">利用できる操作を確認中です。</Typography> : null;
  }
  const items = operation.menu.actions.filter(o => matches(target, o));
  // A different revision invalidates local radio choices, confirmations
  // and the human's checkbox. A rerender can never carry approval forward.
  return <BoundOptions key={[target.kind, target.id, s.cursor].join(':')} options={items} target={target} />;
}
