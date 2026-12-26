import { canaryKinds } from '../../../src/v2/runtime-status/actions-contract.ts';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import {
  Alert, Box, Button, ButtonBase, Chip, Divider, FormControlLabel, IconButton,
  Radio, RadioGroup, Stack, TextField, Tooltip, Typography,
} from '@mui/material';
import { useColorScheme } from '@mui/material/styles';
import type {
  AccountStatus, AgentStatus, Freshness, IssueStatus, Observation, ProjectStatus, QuotaStatus,
  ReviewStatus, RouteStatus, RuntimeSnapshot, TaskStatus,
} from '../../../src/v2/runtime-status/contract.ts';
import { AppShell } from '../components/AppShell.tsx';
import { DetailDialog } from '../components/DetailDialog.tsx';
import { MaterialSymbol } from '../components/MaterialSymbol.tsx';
import { NAV_ITEMS } from '../i18n/ja.ts';
import type { NavSection, ThemeModeSetting } from '../types/v2.ts';
import { agentName, approval, freshness, gateState, identity, instant, poolWindow, quotaWait, reason, reconciling, reserveState, short, state, verification } from './presentation.ts';
import type { View } from './feed.ts';
import { draftLabels } from './operation-labels.ts';
import { ActionInbox } from './ActionInbox.tsx';
import { BatchResults } from './BatchResults.tsx';
import { WorkList } from './WorkList.tsx';
import { inboxRows, type Detail, type Select } from './decisions.ts';
import { OperationContext, OperationNotice, OperationPanel, IssueProgress, type Operator } from './OperationPanel.tsx';

type Tone = 'primary' | 'warning' | 'success' | 'error' | 'neutral';
const projectState = { enabled: '有効', paused: '一時停止', disabled: '無効' };
const authState = { authorized: '認証済み', expired: '認証期限切れ', denied: '認証拒否', unknown: '不明', unavailable: '利用不能' };
const poolState = { available: '利用可能', limited: '利用制限中', unknown: '不明', unavailable: '利用不能' };
const recovery = { none: '不要', review: '要確認', blocked: '復旧不可', reconciling: '照合待ち' };
const attemptState = { reserved: '予約済み', launching: '起動中', running: '実行中', succeeded: '成功', failed: '失敗', interrupted: '中断', reconcile_required: '照合待ち' };
const sessionState = { active: '実行中', resumable: '再開可能', invalid: '無効', unknown: '不明' };
const statusLabel = { live: '接続済み', loading: '読み込み中', connecting: '接続中', refreshing: '再取得中', expired: '認証期限切れ', offline: '切断', invalid: '再照合中' };
const projectName = (project: ProjectStatus) => project.repository ?? 'Repository ' + project.repositoryId;
const attention = (t: TaskStatus) => ['failed', 'blocked', 'approval_required'].includes(t.status)
  || t.waitReason === 'auth_error' || t.recovery === 'review' || reconciling(t);
const taskTone = (t: TaskStatus): Tone => {
  if (t.status === 'running' || t.status === 'verifying') return 'primary';
  if (t.status === 'failed' || t.status === 'blocked' || t.waitReason === 'auth_error') return 'error';
  if (t.status === 'completed') return 'success';
  return quotaWait(t) || attention(t) ? 'warning' : 'neutral';
};
function Tag({ text, tone = 'neutral' }: { text: string; tone?: Tone }) {
  return <Chip component="span" size="small" color={tone === 'neutral' ? 'default' : tone} label={text}
    sx={{ fontWeight: 620, height: 25, fontSize: '.76rem', maxWidth: '100%' }} />;
}
function Age({ value }: { value: Freshness }) {
  return <Tag text={freshness[value]} tone={value === 'current' ? 'success' : value === 'stale' || value === 'reconciling' ? 'warning' : 'neutral'} />;
}
function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className="runtime-data">{rows.flatMap(([title, value]) => [
    <dt key={title + ':key'}>{title}</dt>, <dd key={title + ':value'}>{value ?? '不明'}</dd>,
  ])}</dl>;
}
function Observed({ fact }: { fact: Observation }) {
  return <Facts rows={[
    ['鮮度', <Age value={fact.freshness} />], ['観測日時', instant(fact.observedAt)],
    ['有効期限', instant(fact.validUntil, '未設定')],
  ]} />;
}
function Route({ s, route, title }: { s: RuntimeSnapshot; route: RouteStatus | null; title: string }) {
  const account = s.accounts.find(a => a.id === route?.accountId);
  const agent = s.agents.find(a => a.id === route?.agentId);
  return <Stack spacing={1}>
    <Typography component="h3">{title}</Typography>
    {route ? <Facts rows={[
      ['エージェント', agent ? agentName[agent.kind] + ' · ' + route.agentId : route.agentId],
      ['Provider ID', route.providerId],
      ['アカウント', account?.alias ? account.alias + ' · ' + account.id : route.accountId ?? '未指定'],
      ['モデル', route.model ?? '未計測'], ['推論強度', route.effort ?? '未計測'],
      ['Quota Pool', route.poolIds.join('\n') || '未設定'],
    ]} /> : <Typography variant="body2" color="text.secondary">未計測</Typography>}
  </Stack>;
}
function Group({ name, action, children }: { name: string; action?: ReactNode; children: ReactNode }) {
  return <section aria-label={name}>
    <div className="section-heading"><Typography component="h2">{name}</Typography>{action}</div>
    {children}
  </section>;
}
function Rows({ count, children, empty = '該当する項目はありません' }: { count: number; children: ReactNode; empty?: string }) {
  return count ? <ul className="list">{children}</ul> : <div className="empty">{empty}</div>;
}
function Entry({ title, tags, info, sub, onClick }: { title: ReactNode; tags?: ReactNode; info?: ReactNode; sub?: ReactNode; onClick: () => void }) {
  return <li><ButtonBase onClick={onClick}>
    <span className="entry">
      <span className="line"><strong>{title}</strong>{tags}</span>
      {info && <small>{info}</small>}
      {sub && <small>{sub}</small>}
    </span>
    <MaterialSymbol name="chevron_right" sx={{ color: 'text.secondary' }} />
  </ButtonBase></li>;
}
function TaskRows({ s, tasks, select, sessions = false }: { s: RuntimeSnapshot; tasks: TaskStatus[]; select: Select; sessions?: boolean }) {
  return <Rows count={tasks.length} empty={sessions ? '記録されたセッションはありません' : '該当するタスクはありません'}>
    {tasks.map(t => {
      const { issue, label } = identity(s, t);
      const attempt = t.attempt, session = attempt?.session;
      const route = attempt?.effectiveRoute;
      const info = t.stopReason ?? t.waitReason;
      return <Entry key={t.id} title={label} tags={<Tag text={state[t.status]} tone={taskTone(t)} />}
        info={info ? [issue?.title, reason(info)].filter(Boolean).join(' · ') : issue?.title}
        sub={<>{session && <>{sessions && <code>{short(session.id)} · </code>}進捗 {session.progressEvents}件 · </>}
          {route ? <>{route.model ?? 'モデル未計測'} · {route.effort ?? '推論強度未計測'}</>
            : attempt ? '実行モデル未計測' : '起動前'}</>}
        onClick={() => select({ kind: 'task', id: t.id })} />;
    })}
  </Rows>;
}
function Pools({ s, select }: { s: RuntimeSnapshot; select: Select }) {
  return <Group name="利用枠">
    <Rows count={s.quota.length} empty="利用枠は未計測です">
      {s.quota.map(q => <Entry key={q.id} title={poolWindow(q.window)} tags={<Age value={q.freshness} />}
        info={<><b>{q.remaining === null ? '残量不明' : '残り ' + q.remaining + '枠'}</b> · 予約中 {q.held}枠 · {poolState[q.status]}</>}
        sub={<>Pool <code>{short(q.id)}</code> · リセット {instant(q.resetsAt, '不明')}</>}
        onClick={() => select({ kind: 'quota', id: q.id })} />)}
    </Rows>
  </Group>;
}
function Accounts({ s, select, onlyAlerts = false }: { s: RuntimeSnapshot; select: Select; onlyAlerts?: boolean }) {
  const accounts = onlyAlerts ? s.accounts.filter(a => a.auth !== 'authorized' || a.freshness !== 'current') : s.accounts;
  if (onlyAlerts && !accounts.length) return null;
  return <Group name={onlyAlerts ? '確認が必要なアカウント' : 'アカウント'}>
    <Rows count={accounts.length}>
      {accounts.map(a => <Entry key={a.id} title={a.alias ?? short(a.id)}
        tags={<Tag text={authState[a.auth]} tone={a.auth === 'expired' || a.auth === 'denied' ? 'error' : 'neutral'} />}
        info={<>認証状態の鮮度：{freshness[a.freshness]} · 観測 {instant(a.observedAt)}</>}
        onClick={() => select({ kind: 'account', id: a.id })} />)}
    </Rows>
  </Group>;
}

function Dashboard({ s, select }: { s: RuntimeSnapshot; select: Select }) {
  const running = s.tasks.filter(t => t.status === 'running');
  const waiting = s.tasks.filter(quotaWait);
  const important = s.tasks.filter(t => attention(t) || (t.status !== 'queued' || t.waitReason || s.readOnly) && ['paused', 'queued', 'review', 'quota_wait'].includes(t.status));
  const counters = [
    ['play_circle', '実行中', running.length], ['schedule', '利用枠待ち', waiting.length],
    ['manage_search', '照合待ち', s.tasks.filter(reconciling).length],
    ['rate_review', 'レビュー対象', s.reviews.length],
  ] as const;
  return <>
    <ActionInbox select={select} />
    <div className="totals" role="group" aria-label="実行状況">
      {counters.map(([icon, title, count]) => <div className="metric" key={icon}>
        <span className="symbol"><MaterialSymbol name={icon} size={22} filled /></span>
        <div className="number"><small>{title}</small><b>{count}</b></div>
      </div>)}
    </div>
    <div className="overview">
      <Stack spacing={2.5} sx={{ minWidth: 0 }}>
        <Group name="実行中のタスク"><TaskRows s={s} tasks={running} select={select} /></Group>
        <Group name="待機・要確認"><TaskRows s={s} tasks={important} select={select} /></Group>
      </Stack>
      <Stack spacing={2.5} sx={{ minWidth: 0 }}>
        <Pools s={s} select={select} />
        <Accounts s={s} select={select} onlyAlerts />
      </Stack>
    </div>
  </>;
}
function Issues({ s, select }: { s: RuntimeSnapshot; select: Select }) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLocaleLowerCase('ja-JP');
  const rows = s.projects.flatMap(p => p.issues.map(i => ({ p, i })))
    .filter(({ p, i }) => [projectName(p), '#' + i.number, i.title ?? '', i.id].join(' ').toLocaleLowerCase('ja-JP').includes(needle));
  return <>
    <TextField size="small" label="Issueを検索" placeholder="リポジトリ名・番号・件名" type="search" value={query}
      sx={{ width: '100%', maxWidth: 520 }} onChange={e => setQuery(e.target.value)} />
    <Group name="Issue一覧">
      <Rows count={rows.length}>{rows.map(({ p, i }) => {
        const tasks = s.tasks.filter(t => t.projectId === p.id && t.issueId === i.id);
        return <Entry key={i.id} title={projectName(p) + (i.number ? ' #' + i.number : '')}
          tags={tasks.length ? tasks.map(t => <Tag key={t.id} text={state[t.status]} tone={taskTone(t)} />) : <Tag text="未投入" />}
          info={i.title} sub={i.waitReason && reason(i.waitReason)}
          onClick={() => select({ kind: 'issue', id: i.id })} />;
      })}</Rows>
    </Group>
  </>;
}
function Projects({ s, select }: { s: RuntimeSnapshot; select: Select }) {
  return <Group name="プロジェクト一覧"><Rows count={s.projects.length}>
    {s.projects.map(p => <Entry key={p.id} title={projectName(p)}
      tags={<Tag text={projectState[p.status]} tone={p.status === 'enabled' ? 'primary' : 'warning'} />}
      info={<>Gate：{gateState[p.gate]} · Issue {p.issues.length}件 · <span className="inline-unit">ポリシー {p.policyRevision ?? '未計測'}</span></>}
      onClick={() => select({ kind: 'project', id: p.id })} />)}
  </Rows></Group>;
}
function Agents({ s, select }: { s: RuntimeSnapshot; select: Select }) {
  return <div className="overview">
    <Stack spacing={2.5} sx={{ minWidth: 0 }}>
      <Group name="エージェント一覧"><Rows count={s.agents.length}>
        {s.agents.map(a => <Entry key={a.id} title={agentName[a.kind]}
          tags={<Age value={a.freshness} />}
          info={availability(a) + ' · ' + short(a.id) + ' · 観測 ' + instant(a.observedAt)}
          onClick={() => select({ kind: 'agent', id: a.id })} />)}
      </Rows></Group>
      <Accounts s={s} select={select} />
    </Stack>
    <Pools s={s} select={select} />
  </div>;
}
function availability(a: AgentStatus) {
  return { available: '利用可能', unavailable: '利用不能', unknown: '不明' }[a.availability];
}
function Reviews({ s, select }: { s: RuntimeSnapshot; select: Select }) {
  return <Group name="レビュー一覧"><Rows count={s.reviews.length}>
    {s.reviews.map(r => {
      const task = s.tasks.find(t => t.id === r.taskId)!;
      const { label, issue } = identity(s, task);
      return <Entry key={r.taskId} title={label}
        tags={<Tag text={r.approval === 'unmeasured' ? '承認：未計測' : approval[r.approval]} tone={r.approval === 'granted' ? 'success' : 'warning'} />}
        info={(issue?.title ? issue.title + ' · ' : '') + '検証：' + verification[r.verification] + ' · ' + draftLabels(task.status, r.draftPrId).summary}
        sub={r.diff && <code>{r.diff.base.slice(0, 12)} → {r.diff.head.slice(0, 12)}</code>}
        onClick={() => select({ kind: 'review', id: r.taskId })} />;
    })}
  </Rows></Group>;
}
function Settings({ s, themeMode, onTheme }: { s: RuntimeSnapshot; themeMode: ThemeModeSetting; onTheme: (mode: ThemeModeSetting) => void }) {
  return <>
    <Group name="外観">
      <RadioGroup row aria-label="表示テーマ" value={themeMode} onChange={(_, v) => onTheme(v as ThemeModeSetting)}>
        <FormControlLabel value="system" control={<Radio size="small" />} label="システムに合わせる" />
        <FormControlLabel value="light" control={<Radio size="small" />} label="ライト" />
        <FormControlLabel value="dark" control={<Radio size="small" />} label="ダーク" />
      </RadioGroup>
    </Group>
    <Divider />
    <Group name="接続先と観測時刻"><Facts rows={[
      ['環境', '合成環境（ローカル）'], ['権限', s.readOnly ? '読み取り専用' : '合成環境でのみ操作可'], ['新規実行', s.paused ? '一時停止中' : '有効'],
      ['世代', s.generation], ['revision', s.revision], ['観測時刻', instant(s.observedAt) + ' JST'], ['cursor', s.cursor],
      ['本番接続', '利用不能'], ['実アカウント', '利用不能'], ['GitHubへの公開', '利用不能'],
    ]} /></Group>
  </>;
}

function ProjectDetail({ p }: { p: ProjectStatus }) {
  return <Facts rows={[
    ['Project ID', p.id], ['リポジトリ', p.repository], ['Repository ID', p.repositoryId],
    ['ポリシー', p.policyRevision], ['実行設定', projectState[p.status]], ['Gate', gateState[p.gate]], ['Issue', p.issues.length + '件'],
  ]} />;
}
function IssueDetail({ s, issue, select }: { s: RuntimeSnapshot; issue: IssueStatus; select: Select }) {
  return <>
    <Facts rows={[
      ['件名', issue.title], ['Issue ID', issue.id], ['待機理由', reason(issue.waitReason)],
      ['次回試行', instant(issue.retryAt, '未定')],
    ]} />
    <Route s={s} route={issue.route} title="Issueの実行設定" />
    <Stack sx={{ alignItems: 'flex-start' }}>{s.tasks.filter(t => t.issueId === issue.id).map(t =>
      <Button key={t.id} onClick={() => select({ kind: 'task', id: t.id })}>タスク {short(t.id)} · {state[t.status]}</Button>)}</Stack>
  </>;
}
function TaskDetail({ s, task: t, select }: { s: RuntimeSnapshot; task: TaskStatus; select: Select }) {
  const { issue, project } = identity(s, t), a = t.attempt, session = a?.session;
  return <>
    <Facts rows={[
      ['件名', issue?.title], ['Task ID', t.id], ['タスク状態', state[t.status]], ['タスクのrevision', t.revision],
      ['待機理由', reason(t.waitReason)], ['停止理由', reason(t.stopReason)], ['復旧', recovery[t.recovery]],
      ['Checkpoint', t.checkpointId ?? 'なし'], ['現在のGate', project ? gateState[project.gate] : null],
    ]} />
    {a ? <>
      <Typography component="h3">Attempt {a.number}</Typography>
      <Facts rows={[
        ['Attempt ID', a.id], ['工程', { plan: '計画', implement: '実装', repair: '修正' }[a.stage]], ['実行状態', attemptState[a.status]],
        ['Domainの予約', reserveState[a.reservation]], ['Gate解放の確認', a.gateConfirmed ? '確認済み' : '未確認'],
        ['最新の連番', a.lastSequence], ['未処理の報告', a.pendingReports + '件'],
      ]} />
      <Typography component="h3">セッション</Typography>
      {session ? <Facts rows={[
        ['Session ID', session.id], ['状態', sessionState[session.status]], ['進捗報告', session.progressEvents + '件'],
        ['最終応答', instant(t.telemetry.heartbeatAt)],
      ]} /> : <Typography variant="body2">セッションは未確認です</Typography>}
      <Observed fact={t.telemetry} />
      <Route s={s} route={a.effectiveRoute} title="実行時の確認値" />
      <Route s={s} route={a.route} title="予約時の設定値" />
    </> : <Typography variant="body2">まだ実行予約がありません。</Typography>}
    {s.reviews.some(r => r.taskId === t.id) &&
      <Button onClick={() => select({ kind: 'review', id: t.id })}>変更内容と検証結果を確認</Button>}
  </>;
}
function AccountDetail({ s, a, select }: { s: RuntimeSnapshot; a: AccountStatus; select: Select }) {
  const poolIds = new Set(a.routes.flatMap(route => route.poolIds));
  return <>
    <Facts rows={[['Account ID', a.id], ['認証状態', authState[a.auth]], ['Provider ID', a.providerId]]} />
    <Observed fact={a} />
    {poolIds.size > 0 && <Stack component="section" aria-label="関連する利用枠" spacing={1}>
      <Typography component="h3">関連する利用枠</Typography>
      {s.quota.filter(q => poolIds.has(q.id)).map(q =>
        <Button variant="outlined" key={q.id} onClick={() => select({ kind: 'quota', id: q.id })}>
          {poolWindow(q.window)} · {short(q.id)} · {poolState[q.status]} · {freshness[q.freshness]}
        </Button>)}
    </Stack>}
    {a.routes.map((r, i) => <Route s={s} key={i} route={r} title={'実行設定 ' + (i + 1)} />)}
  </>;
}
function PoolDetail({ s, q, select }: { s: RuntimeSnapshot; q: QuotaStatus; select: Select }) {
  const accounts = s.accounts.filter(a => a.routes.some(route => route.poolIds.includes(q.id)));
  return <>
    <Facts rows={[
      ['Pool ID', q.id], ['期間', q.window], ['状態', poolState[q.status]], ['残り', q.remaining === null ? '不明' : q.remaining + '枠'],
      ['予約中', q.held + '枠'], ['リセット', instant(q.resetsAt, '不明')], ['次回試行', instant(q.retryAt, '未定')],
    ]} />
    <Observed fact={q} />
    <Stack component="section" aria-label="関連するアカウント" spacing={1}>
      <Typography component="h3">関連するアカウント（{accounts.length}件）</Typography>
      <Typography variant="body2" color="text.secondary">
        {accounts.length ? '表示中の実行設定をもとに集計しています。利用枠を共有していても、課金上限は異なる場合があります。'
          : '表示中の実行設定から関連するアカウントを確認できません。'}
      </Typography>
      {accounts.map(a => <Button variant="outlined" key={a.id} onClick={() => select({ kind: 'account', id: a.id })}>
        {a.alias ? a.alias + ' · ' : ''}{short(a.id)} · {authState[a.auth]}
      </Button>)}
    </Stack>
  </>;
}
function ReviewDetail({ r, status, readOnly }: { r: ReviewStatus; status: TaskStatus['status']; readOnly: boolean }) {
  return <>
    <Facts rows={[
      ['検証結果', verification[r.verification]], ['差分の承認', approval[r.approval]],
      ['承認の有効期限', instant(r.approvalExpiresAt, '未設定')],
      ['Checkpoint', r.checkpointId ?? 'なし'], ['合成Draft PR', draftLabels(status, r.draftPrId).detail],
    ]} />
    <details open={readOnly} className="review-evidence"><summary>差分の識別情報</summary>
    {r.diff ? <Facts rows={[['比較元', r.diff.base], ['対象HEAD', r.diff.head], ['ダイジェスト', r.diff.digest]]} />
      : <Typography variant="body2">差分は未確認です。</Typography>}</details>
  </>;
}
// Keep only identity in local state. Each open detail resolves again against
// the very same immutable snapshot that supplies the parent list and badges.
function selected(s: RuntimeSnapshot, detail: Detail, select: Select): [string, ReactNode] | undefined {
  const { id, kind } = detail;
  if (kind === 'project') {
    const p = s.projects.find(p => p.id === id);
    if (p) return [projectName(p), <ProjectDetail p={p} />];
  }
  if (kind === 'issue') {
    const p = s.projects.find(p => p.issues.some(i => i.id === id)), issue = p?.issues.find(i => i.id === id);
    if (p && issue) return [projectName(p) + (issue.number ? ' #' + issue.number : ''), <IssueDetail s={s} issue={issue} select={select} />];
  }
  if (kind === 'task') {
    const t = s.tasks.find(t => t.id === id);
    if (t) return [identity(s, t).label, <TaskDetail s={s} task={t} select={select} />];
  }
  if (kind === 'agent') {
    const a = s.agents.find(a => a.id === id);
    if (a) return [agentName[a.kind], <>
      <Facts rows={[['Agent ID', a.id], ['状態', availability(a)]]} />
      <Observed fact={a} />
      {s.accounts.flatMap(account => account.routes.filter(r => r.agentId === a.id).map((r, i) =>
        <Route key={account.id + i} s={s} route={r} title={account.alias ?? short(account.id)} />))}
    </>];
  }
  if (kind === 'account') {
    const a = s.accounts.find(a => a.id === id);
    if (a) return [a.alias ?? short(a.id), <AccountDetail s={s} a={a} select={select} />];
  }
  if (kind === 'quota') {
    const q = s.quota.find(q => q.id === id);
    if (q) return ['利用枠 · ' + poolWindow(q.window), <PoolDetail s={s} q={q} select={select} />];
  }
  if (kind === 'review') {
    const r = s.reviews.find(r => r.taskId === id);
    const t = s.tasks.find(t => t.id === id);
    if (r && t) return ['レビュー · ' + identity(s, t).label, <ReviewDetail r={r} status={t.status} readOnly={s.readOnly} />];
  }
}
export function Workspace({ view, refresh, operator }: {
  view: View & { snapshot: RuntimeSnapshot }; refresh: () => void; operator: Operator;
}) {
  const operation = useSyncExternalStore(operator.subscribe, operator.get);
  const heading = useRef<HTMLHeadingElement>(null);
  const [page, setPage] = useState<NavSection>('dashboard');
  const [detail, setDetail] = useState<Detail>();
  const { mode, setMode } = useColorScheme();
  const s = view.snapshot, connected = view.link === 'live';
  const detailContent = useMemo(() => detail && selected(s, detail, setDetail), [s, detail]);
  const title = NAV_ITEMS.find(n => n.id === page)!.label;
  const navigate = (next: NavSection) => {
    if (page === next) window.scrollTo(0, 0);
    setPage(next);
    setDetail(undefined);
  };
  useEffect(() => {
    document.title = title + ' · Local AI Manage v2';
    window.scrollTo(0, 0);
  }, [title]);
  const workList = (surface: 'projects' | 'issues' | 'sessions' | 'reviews', fallback: ReactNode) =>
    s.readOnly || operation.stage === 'unavailable' ? fallback : <WorkList key={surface} surface={surface} select={setDetail} />;
  const decisions = operation.menu && inboxRows(s, operation.menu);
  const canary = operation.menu?.actions.some(o => canaryKinds.some(kind => o.kind === kind));
  const launch = operation.menu?.actions.some(o => o.kind === 'launch_issue' && o.available);
  const intake = operation.menu?.actions.some(o => o.kind === 'enqueue_issue' && o.available);
  const sections = {
    dashboard: <Dashboard s={s} select={setDetail} />,
    projects: workList('projects', <Projects s={s} select={setDetail} />),
    issues: workList('issues', <Issues s={s} select={setDetail} />),
    sessions: workList('sessions', <Group name="セッション一覧"><TaskRows s={s} tasks={s.tasks.filter(t => t.attempt?.session)} select={setDetail} sessions /></Group>),
    agents: <Agents s={s} select={setDetail} />,
    reviews: workList('reviews', <Reviews s={s} select={setDetail} />),
    settings: <Settings s={s} themeMode={mode ?? 'system'} onTheme={setMode} />,
  };
  const connection = connected ? (s.paused ? '新規実行を一時停止中' : '合成環境に接続済み') : statusLabel[view.link];
  const warning = !connected && <Alert severity="warning" role="status">
    {view.link === 'invalid' ? '受信データが一致しないため、再取得しています。' : '接続を確認しています。'}最後に確認できた情報を表示中です。
  </Alert>;
  return <AppShell activeNav={page} onSelectNav={navigate} globalPaused={s.paused} daemonConnected={connected}
    globalConcurrency={null} runningCount={s.tasks.filter(t => t.status === 'running').length}
    attentionCount={s.readOnly ? s.tasks.filter(attention).length : decisions?.length ?? 0} pendingReviewCount={s.reviews.filter(r => !r.draftPrId).length}
    themeMode={mode ?? 'system'} onChangeThemeMode={setMode}
    runtime={{ afterMobileNavigation: () => heading.current?.focus({ preventScroll: true }), status: connection, action: <Tag text={s.readOnly ? '読み取り専用' : '合成操作'} tone={s.readOnly ? 'neutral' : 'primary'} /> }}>
    <OperationContext.Provider value={{ s, operator, operation }}>
    <Box className="runtime" data-operation={operation.stage} data-revision={s.revision} data-observed-at={s.observedAt} data-feed={view.link}>
      <header>
        <Typography ref={heading} tabIndex={-1} component="h1">{title}</Typography>
        <div className="meta">
          <Box component="span" sx={{ display: { sm: 'none' } }}>{connection}</Box>
          <span>rev. {s.revision}</span><time dateTime={new Date(s.observedAt).toISOString()}>{instant(s.observedAt)} JST</time>
        </div>
        <Tooltip title="最新の状態を取得"><IconButton aria-label="最新の状態を取得" sx={{ p: 1.25 }} onClick={refresh}>
          <MaterialSymbol name="refresh" />
        </IconButton></Tooltip>
      </header>
      {warning}
      {!detail && <OperationNotice />}
      {!detail && <BatchResults />}
      {canary && !decisions?.length && page === 'dashboard' && <Alert severity="info" role="note" action={
        <Button color="inherit" onClick={() => navigate(launch || intake ? 'issues' : 'projects')}>
          {launch || intake ? 'Issueを選ぶ' : '登録候補を見る'}
        </Button>}>
        隔離Canary · {launch ? '待機列のIssueで実行設定を確認し、合成実行を開始してください。'
          : intake ? '次に進めるIssueがあります。待機列に追加して、実行設定を確認してください。'
            : s.tasks.length ? '別のプロジェクトも試せます。' : 'まず fixture/project-2 を登録し、Issueを取得してください。'}
        外部には送信しません。
      </Alert>}
      {sections[page]}
      {detail && <DetailDialog title={detailContent?.[0] ?? '表示内容が更新されました'} onClose={() => setDetail(undefined)}>
        <Stack className="runtime-detail" spacing={2}>
          {warning}
          <OperationNotice />
          {detailContent && detail.kind === 'issue' && <IssueProgress issueId={detail.id} select={setDetail} />}
          {detailContent && <OperationPanel target={detail} />}
          {detailContent?.[1] ?? 'このデータは現在の状態に含まれていません。'}
        </Stack>
      </DetailDialog>}
    </Box>
    </OperationContext.Provider>
  </AppShell>;
}
