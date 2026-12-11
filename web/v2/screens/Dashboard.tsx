import { Alert, Box, Button, Stack, TableCell, TableRow, Typography } from '@mui/material';
import { IssueStateChip } from '../components/StatusChip.tsx';
import { WorkTable } from '../components/WorkTable.tsx';
import { agentNames, effectiveModel } from '../format.ts';
import { formatDateTimeJst, formatDuration, ISSUE_STATE_LABELS } from '../i18n/ja.ts';
import type { AppFixtureState, NavSection } from '../types/v2.ts';

export function Dashboard({ data, onNavigate }: { data: AppFixtureState; onNavigate: (page: NavSection, detailId?: string) => void }) {
  const running = data.sessions.filter(session => session.state === 'running');
  const waiting = data.issues.filter(issue => issue.state === 'approval_required');
  const attention = data.issues.filter(issue => issue.state === 'failed' || issue.state === 'blocked');
  const counters = [
    { label: '実行中', count: running.length, page: 'sessions' },
    { label: '待機中', count: data.issues.filter(issue => issue.state === 'queued').length, page: 'issues' },
    { label: '利用上限', count: data.issues.filter(issue => issue.state === 'rate_limited').length, page: 'agents' },
    { label: '承認待ち', count: waiting.length, page: 'reviews' },
  ] as const;
  return (
    <Stack spacing={2.5}>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', sm: 'repeat(4, minmax(0, 1fr))' }, gap: 1 }}>
        {counters.map(({ label, count, page }) => (
          <Button key={label} variant="outlined" onClick={() => onNavigate(page)} sx={{
            bgcolor: 'background.paper', color: 'text.primary', borderColor: 'divider',
            justifyContent: 'space-between', px: 1.5, py: 0.75,
          }}>
            {label}<Typography component="span" variant="h5">{count}</Typography>
          </Button>
        ))}
      </Box>
      <section>
        <Typography component="h2" variant="h6" sx={{ mb: 1 }}>実行中のセッション</Typography>
        <WorkTable label="実行中のセッション" columns={['セッション', 'リポジトリ', 'Issue', 'エージェント', 'モデル', '推論強度', '経過']} empty={!running.length}>
          {running.map(session => (
            <TableRow key={session.id} hover>
              <TableCell><Button onClick={() => onNavigate('sessions', session.id)}>{session.id}</Button></TableCell>
              <TableCell>{session.repo}</TableCell><TableCell>#{session.issueNumber}</TableCell>
              <TableCell>{agentNames[session.agent]}</TableCell><TableCell>{effectiveModel(session)}</TableCell>
              <TableCell>{session.effort ?? '未設定'}</TableCell><TableCell>{formatDuration(session.elapsedSeconds)}</TableCell>
            </TableRow>
          ))}
        </WorkTable>
      </section>
      <section>
        <Typography component="h2" variant="h6" sx={{ mb: 1 }}>利用枠</Typography>
        <WorkTable label="利用枠" columns={['エージェント', 'アカウント', '残量', 'リセット', '次回試行', '観測日時']}>
          {data.agents.map(agent => {
            const nextRetry = data.issues.flatMap(issue => issue.agent === agent.id && issue.nextRetryAt ? [issue.nextRetryAt] : []).sort()[0];
            return (
              <TableRow key={agent.id} hover>
                <TableCell>{agent.name}</TableCell><TableCell>{agent.accountAlias}</TableCell>
                <TableCell>{(agent.quota.stale || !data.daemonConnected) ? '古い情報・' : ''}{agent.quota.remainingLabel}</TableCell>
                <TableCell>{formatDateTimeJst(agent.quota.resetAt)}</TableCell>
                <TableCell>{nextRetry ? formatDateTimeJst(nextRetry) : '—'}</TableCell>
                <TableCell>{formatDateTimeJst(agent.quota.observedAt)}</TableCell>
              </TableRow>
            );
          })}
        </WorkTable>
      </section>
      <section>
        <Typography component="h2" variant="h6" sx={{ mb: 1 }}>対応が必要なIssue</Typography>
        <WorkTable label="対応が必要なIssue" columns={['Issue', '状態', '理由', '操作']} empty={!waiting.length && !attention.length}>
          {[...waiting, ...attention].map(issue => {
            const review = data.reviews.find(item => item.repo === issue.repo && item.issueNumber === issue.number && item.status === 'pending');
            return (
            <TableRow key={issue.id} hover>
              <TableCell>{issue.repo} #{issue.number}</TableCell>
              <TableCell><IssueStateChip state={issue.state} /></TableCell>
              <TableCell>{issue.stateReason}</TableCell>
              <TableCell><Button onClick={() => review ? onNavigate('reviews', review.id) : onNavigate('issues', issue.id)}>
                {review ? 'レビュー' : 'Issueを確認'}
              </Button></TableCell>
            </TableRow>
            );
          })}
        </WorkTable>
        {data.globalPaused && <Alert severity="info" sx={{ mt: 1 }}>新規実行は{ISSUE_STATE_LABELS.paused}です。</Alert>}
      </section>
    </Stack>
  );
}
