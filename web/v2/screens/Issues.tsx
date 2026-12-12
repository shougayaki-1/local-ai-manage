import { useState } from 'react';
import { Alert, Button, Chip, InputAdornment, Link, MenuItem, Stack, TableCell, TableRow, TextField, Typography } from '@mui/material';
import { MaterialSymbol } from '../components/MaterialSymbol.tsx';
import { DetailDialog } from '../components/DetailDialog.tsx';
import { ApprovalCategoryChip, IssueStateChip, PriorityChip } from '../components/StatusChip.tsx';
import { WorkTable } from '../components/WorkTable.tsx';
import { agentNames, effectiveModel, issueUrl } from '../format.ts';
import { formatDateTimeJst, ISSUE_STATE_LABELS, WORKFLOW_STAGE_LABELS } from '../i18n/ja.ts';
import type { AgentItem, IssueItem, ProjectItem } from '../types/v2.ts';

export function Issues({ initialId, issues, agents, projects, dispatchPaused, connected, onUpdate }: {
  initialId?: string;
  issues: IssueItem[];
  agents: AgentItem[];
  projects: ProjectItem[];
  dispatchPaused: boolean;
  connected: boolean;
  onUpdate: (issue: IssueItem, notice: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [repo, setRepo] = useState('');
  const [state, setState] = useState('');
  const [selectedId, setSelectedId] = useState(initialId);
  const [assigned, setAssigned] = useState<AgentItem['id'] | ''>(() => issues.find(issue => issue.id === initialId)?.agent ?? '');
  const selected = issues.find(issue => issue.id === selectedId);
  const project = projects.find(item => item.id === selected?.projectId);
  const term = search.trim().toLowerCase();
  const rows = issues.filter(issue => (!repo || issue.repo === repo) && (!state || issue.state === state) &&
    [issue.repo, `#${issue.number}`, issue.title, ...issue.labels].some(value => value.toLowerCase().includes(term)));
  const dependenciesPending = selected?.dependencies.some(number =>
    !issues.some(issue => issue.repo === selected.repo && issue.number === number && issue.state === 'completed'));
  const queueDisabled = !selected || !['unknown', 'paused'].includes(selected.state) ||
    selected.attempts.some(attempt => attempt.outcome === 'running' || attempt.outcome === 'paused');
  const queueReason = !connected ? '未接続のため待機列に追加できません。' :
    dispatchPaused ? '全体の新規実行を一時停止中です。' :
    !project?.enabled || project.paused ? 'プロジェクトの新規実行を開始できません。' :
    dependenciesPending ? '依存Issueの完了を待っています。' : '';
  const assignable = agents.filter(agent => agent.runtimeStatus !== 'disconnected' && agent.authStatus !== 'unauthenticated');
  const canAssign = selected && ['queued', 'failed', 'unknown', 'paused', 'blocked'].includes(selected.state);

  return (
    <Stack spacing={1.5}>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
        <TextField size="small" label="Issueを検索" value={search} onChange={event => setSearch(event.target.value)}
          sx={{ flex: 1 }} slotProps={{ input: { startAdornment: <InputAdornment position="start">
            <MaterialSymbol name="search" />
          </InputAdornment> } }} />
        <TextField select size="small" label="リポジトリ" value={repo} onChange={event => setRepo(event.target.value)} sx={{ minWidth: 190 }}>
          <MenuItem value="">すべて</MenuItem>
          {projects.map(project => <MenuItem key={project.id} value={project.repo}>{project.repo}</MenuItem>)}
        </TextField>
        <TextField select size="small" label="状態" value={state} onChange={event => setState(event.target.value)} sx={{ minWidth: 132 }}>
          <MenuItem value="">すべて</MenuItem>
          {Object.entries(ISSUE_STATE_LABELS).map(([key, label]) => <MenuItem key={key} value={key}>{label}</MenuItem>)}
        </TextField>
      </Stack>
      <Typography role="status" variant="caption" color="text.secondary">{rows.length}件</Typography>
      <WorkTable label="Issue一覧" columns={['Issue', '状態', '優先度', 'リポジトリ', '依存Issue', 'エージェント', 'モデル', '推論強度', '次回試行', 'PR']} empty={!rows.length}>
        {rows.map(issue => (
          <TableRow key={issue.id} hover>
            <TableCell sx={{ minWidth: { xs: 195, sm: 220, xl: 275 }, maxWidth: 410, whiteSpace: 'normal !important' }}>
              <Button onClick={() => { setSelectedId(issue.id); setAssigned(issue.agent ?? ''); }}
                sx={{ textAlign: 'left', justifyContent: 'flex-start', lineHeight: 1.4 }}>
                #{issue.number} {issue.title}
              </Button>
            </TableCell>
            <TableCell sx={{ minWidth: 96, maxWidth: 220, whiteSpace: 'normal !important' }}><IssueStateChip state={issue.state} />
              {issue.stateReason && <Typography variant="caption" color="text.secondary" component="div">{issue.stateReason}</Typography>}
            </TableCell>
            <TableCell><PriorityChip priority={issue.priority} /></TableCell>
            <TableCell sx={{ whiteSpace: 'normal !important', overflowWrap: 'anywhere', minWidth: 96 }}>{issue.repo}</TableCell>
            <TableCell>{issue.dependencies.map(number => `#${number}`).join(', ') || '—'}</TableCell>
            <TableCell>{issue.agent ? agentNames[issue.agent] : '未割り当て'}</TableCell>
            <TableCell sx={{ whiteSpace: 'normal !important', overflowWrap: 'anywhere', minWidth: 104 }}>{effectiveModel(issue)}</TableCell><TableCell>{issue.effort ?? '未設定'}</TableCell>
            <TableCell>{issue.nextRetryAt ? formatDateTimeJst(issue.nextRetryAt) : '—'}</TableCell>
            <TableCell>{issue.prUrl ? <Link href={issue.prUrl}>#{issue.prNumber}</Link> : '—'}</TableCell>
          </TableRow>
        ))}
      </WorkTable>
      {selected && (
        <DetailDialog title={`#${selected.number} ${selected.title}`} onClose={() => setSelectedId(undefined)}>
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
              <IssueStateChip state={selected.state} />
              <PriorityChip priority={selected.priority} />
              <Link href={issueUrl(selected.repo, selected.number)}>GitHubでIssueを開く</Link>
              {selected.prUrl && <Link href={selected.prUrl}>PR #{selected.prNumber}</Link>}
            </Stack>
            <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{selected.body}</Typography>
            <Stack direction="row" useFlexGap sx={{ gap: 0.5, flexWrap: 'wrap' }}>{selected.labels.map(label => <Chip key={label} label={label} variant="outlined" />)}</Stack>
            <Typography variant="body2">{selected.stateReason} · {formatDateTimeJst(selected.updatedAt)}</Typography>
            <Typography variant="body2">工程　{WORKFLOW_STAGE_LABELS[selected.stage]}</Typography>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>Worktree　{selected.worktreeBranch ?? '未作成'}</Typography>
            <Typography variant="body2">設定モデル　{selected.configuredModel ?? '未設定'} ／ 起動モデル　{selected.launchedModel ?? '未取得'} ／ 確認済みモデル　{selected.confirmedModel ?? '未確認'}</Typography>
            <Typography variant="body2">依存Issue　{selected.dependencies.join(', ') || 'なし'}</Typography>
            <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
              <TextField select size="small" label="担当エージェント" value={assigned} disabled={!canAssign}
                onChange={event => setAssigned(event.target.value as typeof assigned)} sx={{ minWidth: 155 }}>
                <MenuItem value="">未割り当て</MenuItem>
                {agents.map(agent => <MenuItem key={agent.id} value={agent.id} disabled={!assignable.includes(agent)}>{agent.name}</MenuItem>)}
              </TextField>
              <Button variant="outlined" disabled={!canAssign || !assignable.some(agent => agent.id === assigned) || assigned === selected.agent} onClick={() => {
                const agent = assignable.find(item => item.id === assigned);
                if (!agent) return;
                const model = project?.defaultAgent === agent.id ? project.defaultModel : agent.availableModels[0];
                const effort = project?.defaultAgent === agent.id ? project.defaultEffort : agent.supportedEfforts[0];
                onUpdate({ ...selected, agent: agent.id, configuredModel: model ?? null, effort: effort ?? null, updatedAt: new Date().toISOString() }, '担当エージェントを変更しました');
              }}>割り当て</Button>
              <Button variant="contained" disabled={queueDisabled || Boolean(queueReason)}
                onClick={() => onUpdate({ ...selected, state: 'queued', stateReason: '実行順を待っています', nextRetryAt: null, updatedAt: new Date().toISOString() }, 'Issueを待機列に追加しました')}>待機列に追加</Button>
            </Stack>
            {queueReason && !queueDisabled && <Alert severity="info">{queueReason}</Alert>}
            {selected.state === 'failed' && <Typography variant="body2">この実行は終了しています。失敗の理由を実行履歴で確認できます。</Typography>}
            {selected.approvalCategories.length > 0 && <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
              {selected.approvalCategories.map(category => <ApprovalCategoryChip key={category} category={category} />)}
            </Stack>}
            {!canAssign && <Typography variant="body2">現在の状態では担当を変更できません。</Typography>}
            <Typography component="h3" variant="h6">実行履歴</Typography>
            <WorkTable label="実行履歴" columns={['回', 'セッション', 'モデル', '推論強度', '開始', '終了', '結果']} empty={!selected.attempts.length}>
              {selected.attempts.map(attempt => (
                <TableRow key={attempt.attemptNumber}>
                  <TableCell>{attempt.attemptNumber}</TableCell><TableCell>{attempt.sessionId}</TableCell>
                  <TableCell>{attempt.model}</TableCell><TableCell>{attempt.effort ?? '未設定'}</TableCell>
                  <TableCell>{formatDateTimeJst(attempt.startedAt)}</TableCell><TableCell>{formatDateTimeJst(attempt.endedAt)}</TableCell>
                  <TableCell>{attempt.summary}</TableCell>
                </TableRow>
              ))}
            </WorkTable>
          </Stack>
        </DetailDialog>
      )}
    </Stack>
  );
}
