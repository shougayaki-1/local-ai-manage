import { useState } from 'react';
import { Button, ButtonBase, Chip, Stack, Typography, useMediaQuery } from '@mui/material';
import { MaterialSymbol } from '../components/MaterialSymbol.tsx';
import { inboxRows, nextAction, nextReason, type Select } from './decisions.ts';
import { OperationPanel, useOperations } from './OperationPanel.tsx';
import { controlLabel } from './operation-labels.ts';
import { freshness, gateState, identity, instant, short, state } from './presentation.ts';

type Decision = ReturnType<typeof inboxRows>[number];

function DecisionBody({ item, select }: { item: Decision; select: Select }) {
  const { s } = useOperations();
  const { issue, project, task, advice, detail } = item;
  const account = s.accounts.find(a => a.id === issue?.route?.accountId);
  const attempt = task.attempt;
  return <div className="decision-body" role="region" aria-label="判断材料と操作" data-next={advice.next}>
    <div className="decision-heading">
      <Typography component="h3">{issue?.title ?? item.heading}</Typography>
      <span>{item.label}</span>
    </div>
    {detail.kind !== 'review' && <Typography variant="body2">{nextReason(advice, task)}</Typography>}
    {detail.kind === 'account' && account && <Stack spacing={1} sx={{ alignItems: "flex-start" }}>
      <Typography variant="body2">{account.alias ?? short(account.id)} · {freshness[account.freshness]} · 最終観測 {instant(account.observedAt)}</Typography>
      <Typography variant="body2" color="text.secondary">合成環境ではログインや認証情報の変更はできません。</Typography>
      <Button variant="outlined" onClick={() => select(detail)}>アカウントの詳細</Button>
    </Stack>}
    {detail.kind === 'task' && <div className="decision-facts">
      <span>状態：{state[task.status]}</span>
      {project && <span>Gate：{gateState[project.gate]}</span>}
      {attempt && <span>Attempt {attempt.number} · 未処理の報告 {attempt.pendingReports}件</span>}
      {attempt?.session && <span>Session：{short(attempt.session.id)}</span>}
      {task.checkpointId && <span>Checkpoint：{short(task.checkpointId)}</span>}
    </div>}
    {detail.kind === 'project' && <Typography variant="body2">対象：{item.repository} 全体 · Issue {project?.issues.length}件</Typography>}
    <OperationPanel target={detail} />
  </div>;
}

export function ActionInbox({ select }: { select: Select }) {
  const { s, operator, operation } = useOperations();
  const [chosen, choose] = useState<string>();
  const [collapsed, collapse] = useState(false);
  const split = useMediaQuery('(min-width: 1150px)');
  if (s.readOnly) return null;
  const menu = operation.stage === 'ready' && !operation.batch?.running && operation.menu?.cursor === s.cursor
    ? operation.menu : undefined;
  const waiting = menu?.advice && inboxRows(s, menu);
  const deferred = menu?.advice?.filter(a => a.next === 'review_held' || a.next === 'changes_requested') ?? [];
  const rows = waiting && [...waiting, ...deferred.flatMap(advice => {
    const task = s.tasks.find(t => t.id === advice.taskId);
    if (!task) return [];
    return [{ ...identity(s, task), task, advice, option: undefined, detail: { kind: 'review' as const, id: task.id } }];
  })];
  const current = rows?.find(row => row.task.id === chosen) ?? rows?.[0];
  const body = current && <DecisionBody key={current.task.id} item={current} select={select} />;
  return <section aria-label="判断待ち" className="action-inbox" aria-busy={!menu}>
    <div className="section-heading">
      <Typography component="h2">判断待ち {waiting && <Chip size="small" color={waiting.length ? 'warning' : 'default'} label={waiting.length + '件'} />}
        {!!deferred.length && <Chip size="small" label={'保留・依頼済み ' + deferred.length + '件'} />}</Typography>
      <Typography variant="body2" color="text.secondary">Action Inbox</Typography>
    </div>
    {!rows ? <Typography variant="body2" color="text.secondary">
      {operation.stage === 'unavailable' || menu ? '判断待ちを取得できません。' : '操作できる項目を確認しています。'}
    </Typography> : !rows.length ? <Typography variant="body2" color="text.secondary">今、判断が必要な項目はありません。</Typography> :
      <div className="decision-desk">
        <ul className="decisions">{rows.map(item => {
          const { task, issue, advice, option } = item;
          const active = current?.task.id === task.id && (split || !collapsed);
          const simple = !active && option && ['reconcile', 'verify'].includes(option.kind);
          return <li key={task.id} data-selected={active} data-next={advice.next}>
            <div className="decision-item">
              <ButtonBase className="decision-open" aria-pressed={split ? active : undefined}
                aria-expanded={split ? undefined : active} onClick={() => { choose(task.id); collapse(active && !split); }}>
                <span className="entry">
                  <span className="line"><strong>{issue?.title ?? item.heading}</strong></span>
                  <small>{item.label}</small>
                  <span className="decision-next">{
                    option?.kind === 'reconcile' && ['reserved', 'verifying'].includes(task.status)
                      ? controlLabel(option, s.tasks)
                      : simple ? option.kind === 'reconcile' ? '終了未確認' : '検証前' : nextAction[advice.next]
                  }</span>
                </span>
                {!simple && <MaterialSymbol name={active && !split ? 'expand_more' : 'chevron_right'} size={18} />}
              </ButtonBase>
              {simple && <Button size="small" variant="outlined" onClick={() => void operator.send(option)}>
                {controlLabel(option, s.tasks)}
              </Button>}
            </div>
            {active && !split && body}
          </li>;
        })}</ul>
        {split && body}
      </div>}
  </section>;
}
