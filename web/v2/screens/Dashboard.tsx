import { useId } from 'react';
import type { ReactNode } from 'react';
import { Alert, Box, Button, ButtonBase, Stack, TableCell, TableRow, Typography } from '@mui/material';
import { MaterialSymbol } from '../components/MaterialSymbol.tsx';
import { QuotaSummary } from '../components/QuotaSummary.tsx';
import { IssueStateChip } from '../components/StatusChip.tsx';
import { WorkTable } from '../components/WorkTable.tsx';
import { agentNames, effectiveModel } from '../format.ts';
import { formatDateTimeJst, formatDuration } from '../i18n/ja.ts';
import type { AppFixtureState, NavSection } from '../types/v2.ts';

function DashboardPanel({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <Box component="section" aria-labelledby={id} sx={{
      minWidth: 0, p: { xs: 1.5, sm: 2.5 }, borderRadius: '24px', bgcolor: 'm3.surfaceContainerLow',
    }}>
      <Typography id={id} component="h2" variant="h6" sx={{ mb: 1.5 }}>{title}</Typography>
      {children}
    </Box>
  );
}

export function Dashboard({ data, onNavigate }: {
  data: AppFixtureState;
  onNavigate: (page: NavSection, detailId?: string) => void;
}) {
  const running = data.sessions.filter(session => session.state === 'running');
  const queued = data.issues.filter(issue => issue.state === 'queued');
  const limited = data.issues.filter(issue => issue.state === 'rate_limited');
  const awaitingReview = data.issues.filter(issue => issue.state === 'approval_required');
  const attention = data.issues.filter(issue => ['approval_required', 'blocked', 'failed'].includes(issue.state));
  const activity = [...data.issues].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 5);
  const counters = [
    { label: '実行中', count: running.length, page: 'sessions', icon: 'play_circle', bg: 'primaryContainer', fg: 'onPrimaryContainer' },
    { label: '待機中', count: queued.length, page: 'issues', icon: 'schedule', bg: 'secondaryContainer', fg: 'onSecondaryContainer' },
    { label: '利用枠の回復待ち', count: limited.length, page: 'agents', icon: 'hourglass_top', bg: 'tertiaryContainer', fg: 'onTertiaryContainer' },
    { label: '承認待ち', count: awaitingReview.length, page: 'reviews', icon: 'fact_check', bg: 'surfaceContainerHigh', fg: 'onSurface' },
  ] as const;
  const panelGrid = {
    display: 'grid',
    gap: { xs: 1.5, sm: 2.5 },
    gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'minmax(0, 3fr) minmax(0, 2fr)' },
  };
  return (
    <Stack spacing={{ xs: 1.5, sm: 2.5 }}>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', md: 'repeat(4, minmax(0, 1fr))' }, gap: { xs: 1, sm: 2 } }}>
        {counters.map(({ label, count, page, icon, bg, fg }) => (
          <ButtonBase key={page} onClick={() => onNavigate(page)} sx={{
            bgcolor: `m3.${bg}`, color: `m3.${fg}`, borderRadius: '24px', textAlign: 'left',
            justifyContent: 'flex-start', alignItems: 'stretch', flexDirection: 'column', gap: 0.75, p: { xs: 1.5, sm: 2.25 },
            '&.Mui-focusVisible': { outline: '2px solid currentColor', outlineOffset: '2px' },
          }}>
            <MaterialSymbol name={icon} size={24} />
            <Typography component="span" variant="h3" sx={{ fontVariantNumeric: 'tabular-nums' }}>{count}</Typography>
            <Typography component="span" variant="body2" sx={{ fontWeight: 650 }}>{label}</Typography>
          </ButtonBase>
        ))}
      </Box>
      {data.globalPaused && <Alert severity="info">新規実行を一時停止しています。</Alert>}
      <Box sx={panelGrid}>
        <Stack spacing={{ xs: 1.5, sm: 2.5 }} sx={{ minWidth: 0 }}>
          <DashboardPanel title="実行中のセッション">
            <Stack component="ul" divider={<Box component="li" role="presentation" sx={{ borderTop: 1, borderColor: 'divider' }} />}
              spacing={1.25} sx={{ listStyle: 'none', m: 0, p: 0 }}>
              {running.map(session => (
                <Stack component="li" key={session.id} spacing={0.5}>
                  <Stack direction="row" useFlexGap sx={{ gap: 1, alignItems: 'baseline', flexWrap: 'wrap', justifyContent: 'space-between' }}>
                    <Button aria-label={session.id} onClick={() => onNavigate('sessions', session.id)}
                      sx={{ textAlign: 'left', justifyContent: 'start', px: 0 }}>
                      #{session.issueNumber} {session.issueTitle}
                    </Button>
                    <Typography variant="caption" color="text.secondary">{formatDuration(session.elapsedSeconds)}</Typography>
                  </Stack>
                  <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                    {session.repo} ・ {agentNames[session.agent]} ・ {effectiveModel(session)} ・ {session.effort ?? '推論強度未設定'}
                  </Typography>
                </Stack>
              ))}
              {!running.length && <Typography component="li" variant="body2">実行中のセッションはありません</Typography>}
            </Stack>
          </DashboardPanel>
          <DashboardPanel title="待機Issue">
            {queued.map(issue => (
              <Stack key={issue.id} sx={{ pb: 1 }}>
                <Button onClick={() => onNavigate('issues', issue.id)} sx={{ textAlign: 'left', justifyContent: 'start', px: 0 }}>
                  #{issue.number} {issue.title}
                </Button>
                <Typography variant="caption" color="text.secondary">{issue.repo} ・ {issue.stateReason}</Typography>
              </Stack>
            ))}
            {!queued.length && <Typography variant="body2">待機中のIssueはありません</Typography>}
          </DashboardPanel>
          <DashboardPanel title="対応が必要なIssue">
            <WorkTable label="対応が必要なIssue" columns={['Issue', '状態', '理由', '操作']} empty={!attention.length}>
              {attention.map(issue => {
                const review = data.reviews.find(item => item.repo === issue.repo && item.issueNumber === issue.number && item.status === 'pending');
                return (
                  <TableRow key={issue.id} hover>
                    <TableCell>{issue.repo} #{issue.number}</TableCell>
                    <TableCell><IssueStateChip state={issue.state} /></TableCell>
                    <TableCell sx={{ whiteSpace: 'normal !important', minWidth: 120 }}>{issue.stateReason}</TableCell>
                    <TableCell><Button onClick={() => review ? onNavigate('reviews', review.id) : onNavigate('issues', issue.id)}>
                      {review ? 'レビュー' : 'Issueを確認'}
                    </Button></TableCell>
                  </TableRow>
                );
              })}
            </WorkTable>
          </DashboardPanel>
          <DashboardPanel title="最近のアクティビティ">
            <Stack component="ul" spacing={1.25} sx={{ listStyle: 'none', m: 0, p: 0 }}>
              {activity.map(issue => (
                <Box component="li" key={issue.id}>
                  <Typography variant="caption" color="text.secondary">{formatDateTimeJst(issue.updatedAt)} ・ {issue.repo}</Typography>
                  <Button fullWidth onClick={() => onNavigate('issues', issue.id)} sx={{ justifyContent: 'start', textAlign: 'left', px: 0 }}>
                    #{issue.number} {issue.title}
                  </Button>
                  <IssueStateChip state={issue.state} />
                </Box>
              ))}
              {!activity.length && <Typography component="li" variant="body2">更新履歴はありません</Typography>}
            </Stack>
          </DashboardPanel>
        </Stack>
        <Stack spacing={{ xs: 1.5, sm: 2.5 }}>
          <DashboardPanel title="アカウントと利用枠">
            <Stack spacing={1.5}>
              {data.agents.map(agent => {
                const nextRetry = data.issues.flatMap(issue => issue.agent === agent.id && issue.nextRetryAt ? [issue.nextRetryAt] : [])
                  .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
                return (
                  <Stack key={agent.id} spacing={0.5} sx={{ p: 1.5, borderRadius: '16px', bgcolor: 'm3.surfaceContainerLowest' }}>
                    <Stack direction="row" useFlexGap sx={{ gap: 0.75, flexWrap: 'wrap', alignItems: 'baseline' }}>
                      <Typography variant="subtitle2">{agent.name}</Typography>
                      <Typography variant="caption" color="text.secondary">{agent.accountAlias}</Typography>
                    </Stack>
                    <QuotaSummary quota={agent.quota} connected={data.daemonConnected} agentName={agent.name} />
                    {nextRetry && <Typography variant="caption">次回試行 {formatDateTimeJst(nextRetry)}</Typography>}
                  </Stack>
                );
              })}
            </Stack>
          </DashboardPanel>
        </Stack>
      </Box>
    </Stack>
  );
}
