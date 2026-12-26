import { useState } from 'react';
import { Alert, Button, ButtonBase, Checkbox, Chip, FormControlLabel, TextField, Typography } from '@mui/material';
import { canarySlot } from '../../../src/v2/runtime-status/canary-catalog.ts';
import { canaryKinds, type ActionMenu, type ActionOption } from '../../../src/v2/runtime-status/actions-contract.ts';
import type { RouteStatus, RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import { MaterialSymbol } from '../components/MaterialSymbol.tsx';
import { bulkKind, choiceKey, preflight, type BatchTarget, type BulkKind } from './batch.ts';
import { nextAction, nextDetail, nextReason, priorityNames, sources, suggested, type Detail, type Select } from './decisions.ts';
import { draftLabels, operationLabel, operationReason } from './operation-labels.ts';
import { agentName, approval, gateState, identity, reason, sessionTasks, short, state, verification } from './presentation.ts';
import { OperationPanel, useOperations } from './OperationPanel.tsx';

type Surface = 'issues' | 'projects' | 'sessions' | 'reviews';
const names = { issues: 'Issue一覧', projects: 'プロジェクト一覧', sessions: 'セッション一覧', reviews: 'レビュー一覧' };
const groups: Record<Surface, BulkKind[]> = {
  issues: ['queue', 'set_priority', 'select_issue_route'], projects: ['pause', 'resume', 'disable', 'enable', 'select_project_route'],
  sessions: ['cancel'], reviews: [],
};
type Row = BatchTarget & {
  title: string; reference: string; status: string; meta: string; sub?: string; detail: Detail;
  action: string; target?: Detail; command?: ActionOption;
};
const projectStates = { enabled: '有効', paused: '一時停止', disabled: '無効' };

function routeLabel(s: RuntimeSnapshot, r: RouteStatus) {
  const account = s.accounts.find(x => x.id === r.accountId);
  const agent = s.agents.find(x => x.id === r.agentId);
  return [account?.alias ?? (r.accountId ? short(r.accountId) : '未指定'),
    agent ? agentName[agent.kind] : short(r.agentId), r.model ?? 'モデル未計測', r.effort ?? '強度未計測'].join(' / ');
}

function listRows(s: RuntimeSnapshot, menu: ActionMenu, surface: Surface, query: string, status: string): Row[] {
  if (surface === 'projects') return s.projects.map(p => {
    const candidate = menu.actions.find(o => o.projectId === p.id && (o.kind === 'register_project' || o.kind === 'fetch_issues'));
    const slot = candidate && canarySlot(p);
    if (candidate && slot) return { id: p.id, title: slot.name, label: slot.name, reference: '許可済みの合成候補',
      status: candidate.kind === 'register_project' ? '未登録' : '登録済み', meta: slot.description,
      detail: { kind: 'project', id: p.id }, command: candidate.available ? candidate : undefined,
      action: candidate.available ? operationLabel[candidate.kind] : '詳細を確認' };
    const title = p.repository ?? p.repositoryId;
    const pause = menu.actions.find(o => o.projectId === p.id && o.kind === 'pause' && o.available);
    return { id: p.id, title, label: title, reference: 'Issue ' + p.issues.length + '件', status: projectStates[p.status],
      meta: 'Gate：' + gateState[p.gate] + ' · ポリシー ' + (p.policyRevision ?? '未計測'),
      detail: { kind: 'project', id: p.id }, command: pause, action: pause ? '一時停止' : '実行設定を確認' };
  });
  if (surface === 'issues') return s.projects.flatMap(p => p.issues.map((i): Row => {
    const a = menu.advice?.find(x => x.issueId === i.id && x.projectId === p.id);
    const task = s.tasks.find(t => t.issueId === i.id && t.projectId === p.id && (!a || a.taskId === t.id));
    const reference = (p.repository ?? p.repositoryId) + (i.number ? ' #' + i.number : '');
    const title = i.title ?? short(i.id);
    const status = a?.next === 'queue' ? '未着手' : task ? state[task.status] : '未投入';
    const route = [a?.priority && '優先度：' + priorityNames[a.priority], a && sources[a.routeSource],
      i.route && (i.route.model ?? '未計測') + ' / ' + (i.route.effort ?? '未計測')].filter(Boolean).join(' · ');
    const enqueue = menu.actions.find(o => o.issueId === i.id && o.kind === 'enqueue_issue');
    if (enqueue) return { id: i.id, label: reference + ' ' + title, title, reference, status,
      meta: i.route ? routeLabel(s, i.route) : route,
      sub: enqueue.reason === 'decision_pending' ? '先に同じプロジェクトの #1 で合成Draft PRの作成結果を確認してください。' : undefined,
      detail: { kind: 'issue', id: i.id }, command: enqueue.available ? enqueue : undefined,
      action: enqueue.available ? operationLabel.enqueue_issue : '詳細を確認' };
    const command = a?.next === 'queue' && suggested(s, menu, a);
    return { id: i.id, label: reference + ' ' + title, title, reference, status, meta: route,
      sub: a && task && !['queue', 'progress', 'done'].includes(a.next) ? nextReason(a, task) : undefined,
      detail: { kind: 'issue', id: i.id }, target: a && nextDetail(s, a),
      command: command && command.kind === 'queue' ? command : undefined,
      action: a && (a.next !== 'queue' || command) ? nextAction[a.next] : '詳細を確認' };
  })).sort((a, b) => Number(!!b.command) - Number(!!a.command));
  if (surface === 'sessions') return sessionTasks(s, query, status).map(t => {
    const { issue, label } = identity(s, t);
    const { session, effectiveRoute } = t.attempt!;
    const title = issue?.title ?? short(t.id);
    return { id: t.id, title, label: label + ' ' + title, reference: label, status: state[t.status],
      sub: t.stopReason || t.waitReason ? reason(t.stopReason ?? t.waitReason) : undefined,
      meta: short(session!.id) + ' · 進捗 ' + session!.progressEvents + '件 · ' + (effectiveRoute?.model ?? 'モデル未計測')
        + ' / ' + (effectiveRoute?.effort ?? '強度未計測'), detail: { kind: 'task', id: t.id }, action: '進捗を確認' };
  });
  return s.reviews.map(r => {
    const t = s.tasks.find(x => x.id === r.taskId)!;
    const { issue, label } = identity(s, t);
    const title = issue?.title ?? short(t.id);
    const a = menu.advice?.find(x => x.taskId === t.id);
    const meta = '検証：' + verification[r.verification] + ' · ' + draftLabels(t.status, r.draftPrId).summary;
    return { id: t.id, title, reference: label, label: label + ' ' + title,
      status: r.disposition === 'held' ? '保留中' : r.disposition === 'changes_requested' ? '修正依頼済み'
        : r.approval === 'unmeasured' ? '承認：未計測' : approval[r.approval],
      meta, sub: r.brief?.status === 'verified' && r.brief.validUntil > Date.now() ? '変更解説あり（合成例）'
        : r.brief?.status === 'not_generated' ? '解説は未生成' : r.brief?.status === 'unverified' ? '解説は未検証'
          : r.brief ? '解説は無効' : undefined,
      detail: { kind: 'review', id: t.id }, action: a ? nextAction[a.next] : 'レビューを確認' };
  });
}

function choices(s: RuntimeSnapshot, menu: ActionMenu, surface: Surface) {
  const out = new Map<string, { value: string; label: string; kind: BulkKind }>();
  for (const kind of groups[surface]) {
    const options = menu.actions.filter(o => bulkKind(o) === kind);
    if (kind === 'set_priority') options.sort((a, b) => a.priority! - b.priority!);
    for (const o of options) {
      const value = choiceKey(o);
      const label = o.route ? '実行設定：' + routeLabel(s, o.route)
        : o.priority ? '優先度：' + priorityNames[o.priority] : operationLabel[kind];
      out.set(value, { value, label, kind });
    }
  }
  return [...out.values()];
}

function WorkRows({ menu, surface, select, rows, reviewed, markReviews }: {
  menu: ActionMenu; surface: Surface; select: Select; rows: Row[]; reviewed: string[]; markReviews: (ids: string[]) => void;
}) {
  const { s, operator } = useOperations();
  const [choicesMade, setChoices] = useState<string[]>([]);
  const [mode, setMode] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const compare = surface === 'reviews';
  // Review comparison stores navigation only. Checkboxes for human approval
  // are inside a separate, cursor-bound OperationPanel for each actual diff.
  const checked = compare ? reviewed : choicesMade;
  function changeSelection(ids: string[]) {
    setConfirm(false);
    if (compare) markReviews(ids); else setChoices(ids);
  }
  const actions = choices(s, menu, surface);
  const action = actions.find(a => a.value === mode) ?? actions[0];
  const selectRows = compare || !!action || !menu.actions.some(o => canaryKinds.some(kind => o.kind === kind));
  const all = rows.map(r => r.id);
  const selected = rows.filter(r => checked.includes(r.id));
  const candidates = action ? preflight(s, menu, rows, action.value) : [];
  const requested = candidates.filter(r => checked.includes(r.id));
  const eligible = candidates.filter(r => !r.reason).map(r => r.id);
  const allowed = requested.filter(r => !r.reason).length;
  const danger = action?.kind === 'disable' || action?.kind === 'cancel';
  const count = selected.length;
  function send() {
    if (!allowed || !action) return;
    if (danger && !confirm) { setConfirm(true); return; }
    void operator.sendBatch(requested);
  }
  if (!rows.length) return <Typography color="text.secondary" variant="body2">該当する項目はありません。</Typography>;
  return <>
    {selectRows && <div className="multi-bar" role="group" aria-label="一括操作">
      <FormControlLabel label="すべて選択" control={<Checkbox size="small" checked={count === rows.length}
        indeterminate={count > 0 && count < rows.length}
        onChange={(_, on) => changeSelection(on ? all : [])} />} />
      {compare ? <Typography variant="body2">{count ? count + '件を比較中 · 承認は1件ずつ' : '変更を選んで解説を比較できます。承認は1件ずつ行います。'}</Typography> :
        action ? <>
          <TextField size="small" select label="一括操作" className="multi-choice" value={action.value}
            slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
            onChange={e => { setMode(e.target.value); setConfirm(false); }}>
            {actions.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}
          </TextField>
          {!count && (eligible.length ? <Button variant="outlined" size="small"
            onClick={() => changeSelection(eligible)}>実行可能な{eligible.length}件を選択</Button>
            : <span>今この操作を実行できる対象はありません。</span>)}
          {!!count && <>
            <span role="status">{count}件選択 · 実行可能 {allowed}件 · 対象外 {count - allowed}件</span>
            <Button size="small" variant="contained" color={danger ? 'error' : 'primary'} disabled={!allowed} onClick={send}>
              {confirm ? '対象の' + allowed + '件を確定' : action.kind === 'queue' ? allowed + '件を待機列に追加' : allowed + '件に適用'}
            </Button>
          </>}
        </> : <span>実行できる一括操作がありません。</span>}
      {!!count && <Button size="small" onClick={() => changeSelection([])}>選択を解除</Button>}
    </div>}
    {!!count && !compare && <div className="preflight">
      {confirm && <Alert severity="warning" action={<Button color="inherit" onClick={() => setConfirm(false)}>やめる</Button>}>
        {action?.kind === 'cancel' ? '各実行に中止を要求します。終了確認まで予約は残ります。'
          : '対象のプロジェクトで新規実行を無効にします。'}
      </Alert>}
      <strong>{action?.label}</strong>
      <span>1件ずつ保存します。失敗しても反映済みの項目は元に戻りません。</span>
      <ul tabIndex={0} aria-label="選択した対象と実行可否">{requested.map(item => <li key={item.id}>
        <span>{item.label}</span><strong>{item.reason ? '対象外：' + operationReason[item.reason] : '実行可能'}</strong>
      </li>)}</ul>
    </div>}
    {compare && !!count && <div className="compare-grid" role="group" aria-label="選択したレビュー">
      {selected.map(row => <article key={row.id}>
        <Typography component="h3">{row.title}</Typography><small>{row.reference}</small>
        <OperationPanel target={row.detail} />
      </article>)}
    </div>}
    <ul className="list work-rows">{rows.map(row => {
      const active = checked.includes(row.id);
      return <li key={row.id} data-selected={active} data-ref={row.reference}>
        {selectRows && <Checkbox size="small" checked={active} slotProps={{ input: { 'aria-label': row.label + 'を選択' } }}
          onChange={(_, on) => changeSelection(on ? [...checked, row.id] : checked.filter(id => id !== row.id))} />}
        <ButtonBase className="work-description" onClick={() => select(row.detail)}>
          <span className="entry">
            <span className="line"><strong>{row.title}</strong><Chip component="span" size="small" label={row.status} /></span>
            <small>{row.reference}{row.meta && ' · ' + row.meta}</small>
            {row.sub && <small>{row.sub}</small>}
          </span>
          <MaterialSymbol name="chevron_right" sx={{ color: 'text.secondary' }} size={18} />
        </ButtonBase>
        <Button className="work-next" size="small" variant={row.command?.kind === 'queue' ? 'contained' : 'outlined'}
          onClick={() => row.command ? void operator.send(row.command) : select(row.target ?? row.detail)}>{row.action}</Button>
      </li>;
    })}</ul>
  </>;
}

export function WorkList({ surface, select }: { surface: Surface; select: Select }) {
  const { s, operation } = useOperations();
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [reviewed, markReviews] = useState<string[]>([]);
  const menu = operation.stage === 'ready' && !operation.batch?.running && operation.menu?.cursor === s.cursor
    ? operation.menu : undefined;
  const needle = query.trim().toLocaleLowerCase('ja-JP');
  const rows = menu ? listRows(s, menu, surface, needle, status).filter(row => surface !== 'issues' || row.label.toLocaleLowerCase('ja-JP').includes(needle)) : [];
  return <section aria-label={names[surface]}>
    <div className="section-heading">
      <Typography component="h2">{names[surface]}{menu && ' · ' + rows.length + '件'}</Typography>
      {surface === 'sessions' && <SessionSearch query={query} setQuery={setQuery} status={status} setStatus={setStatus} />}
      {surface === 'issues' && <TextField size="small" label="Issueを検索" placeholder="リポジトリ名・番号・件名" type="search" value={query}
        sx={{ width: '100%', maxWidth: 420 }} onChange={e => setQuery(e.target.value)} />}
    </div>
    {menu ? <WorkRows key={JSON.stringify([menu.cursor, operation.menuVersion, surface, needle, status])} rows={rows} surface={surface}
      select={select} menu={menu} reviewed={reviewed} markReviews={markReviews} /> : <Typography variant="body2">
      {operation.stage === 'unavailable' ? '操作候補を取得できません。画面を更新してください。' : '保存された状態を照合しています。'}
    </Typography>}
  </section>;
}

export function SessionSearch({ query, setQuery, status, setStatus }: {
  query: string; setQuery: (value: string) => void; status: string; setStatus: (value: string) => void;
}) {
  return <div className="section-heading" role="group" aria-label="セッションの絞り込み">
    <TextField size="small" label="セッションを検索" placeholder="Issue・ID・状態・理由・モデル（空白で絞り込み）"
      type="search" value={query} sx={{ flex: '1 1 350px', minWidth: 0 }} onChange={e => setQuery(e.target.value)} />
    <TextField size="small" select label="セッションの状態" value={status} sx={{ minWidth: 164 }}
      slotProps={{ select: { native: true }, inputLabel: { shrink: true } }} onChange={e => setStatus(e.target.value)}>
      <option value="">すべての状態</option>
      {Object.entries(state).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </TextField>
  </div>;
}
