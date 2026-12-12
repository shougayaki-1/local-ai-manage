import { useState } from 'react';
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Link, ListItemButton, Paper, Stack, TableCell, TableRow, TextField, Typography } from '@mui/material';
import { IssueStateChip } from '../components/StatusChip.tsx';
import { WorkTable } from '../components/WorkTable.tsx';
import { agentNames, issueUrl } from '../format.ts';
import { formatDateTimeJst, formatDuration } from '../i18n/ja.ts';
import type { SessionItem } from '../types/v2.ts';

const roleNames = { system: 'システム', user: 'ユーザー', agent: 'エージェント' };
const historyModes = { native_resume: '同じセッションを再開', checkpoint_handoff: '別エージェントに引き継ぎ', initial: '初回実行' };

export function Sessions({ initialId, sessions, onUpdate, canResume }: {
  initialId?: string;
  sessions: SessionItem[];
  onUpdate: (session: SessionItem, notice: string) => void;
  canResume: (session: SessionItem) => string;
}) {
  const [selectedId, setSelectedId] = useState(initialId ?? sessions[0]?.id);
  const [instruction, setInstruction] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const selected = sessions.find(session => session.id === selectedId);
  const resumeReason = selected?.state === 'paused' ? canResume(selected) : '';
  const pane = { minWidth: 0, p: { xs: 1.5, sm: 2 }, borderRadius: '24px' };
  return (
    <Box sx={{
      display: 'grid', alignItems: 'start', gap: { xs: 1.5, sm: 2 },
      gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(200px, 1fr) minmax(0, 2fr)', lg: 'minmax(210px, 1fr) minmax(0, 2fr) minmax(305px, 1.5fr)' },
    }}>
      <Paper component="section" aria-labelledby="session-list" variant="outlined" sx={pane}>
        <Typography id="session-list" component="h2" variant="h6" sx={{ mb: 1 }}>セッション一覧</Typography>
        <Stack spacing={0.75} sx={{ maxHeight: { xs: 200, md: 'min(65vh, 600px)' }, overflowY: 'auto', p: 0.5 }}>
          {sessions.map(session => (
            <ListItemButton key={session.id} component="button" aria-label={session.id} aria-pressed={selectedId === session.id}
              selected={selectedId === session.id} onClick={() => { setSelectedId(session.id); setInstruction(''); }}
              sx={{
                flexDirection: 'column', alignItems: 'start', textAlign: 'left', gap: 0.5, borderRadius: '16px', minWidth: 0, flexShrink: 0,
                '&.Mui-selected, &.Mui-selected:hover': { bgcolor: 'm3.secondaryContainer', color: 'm3.onSecondaryContainer' },
              }}>
              <Typography variant="subtitle2" sx={{ overflowWrap: 'anywhere' }}>#{session.issueNumber} {session.issueTitle}</Typography>
              <Typography variant="caption">{session.repo} ・ {agentNames[session.agent]}</Typography>
              <IssueStateChip state={session.state} />
            </ListItemButton>
          ))}
          {!sessions.length && <Typography variant="body2">セッションはありません</Typography>}
        </Stack>
      </Paper>
      {selected && (
        <>
          <Paper component="section" aria-labelledby="session-conversation" variant="outlined" sx={pane}>
            <Stack spacing={1.5}>
              <Typography id="session-conversation" component="h2" variant="h6">会話</Typography>
              <Link href={issueUrl(selected.repo, selected.issueNumber)} sx={{ overflowWrap: 'anywhere' }}>
                #{selected.issueNumber} {selected.issueTitle}
              </Link>
              <Stack component="ol" spacing={1} sx={{ m: 0, p: 0, listStyle: 'none' }}>
                {selected.messages.map(message => (
                  <Stack component="li" key={message.id} spacing={0.5} sx={{
                    p: 1.5, borderRadius: '16px',
                    bgcolor: message.role === 'user' ? 'm3.primaryContainer' : 'm3.surfaceContainerLow',
                    color: message.role === 'user' ? 'm3.onPrimaryContainer' : 'm3.onSurface',
                  }}>
                    <Typography variant="caption">{roleNames[message.role]} ・ {formatDateTimeJst(message.at)}</Typography>
                    <Typography variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{message.text}</Typography>
                  </Stack>
                ))}
                {!selected.messages.length && <Typography variant="body2" component="li">メッセージはありません</Typography>}
              </Stack>
              {selected.supportsInstruction && selected.state === 'running' && <Stack component="form" direction={{ xs: 'column', sm: 'row' }}
                sx={{ gap: 1 }} onSubmit={event => {
                  event.preventDefault();
                  const message = instruction.trim();
                  if (!message) return;
                  onUpdate({ ...selected, messages: [...selected.messages, { id: crypto.randomUUID(), at: new Date().toISOString(), role: 'user', text: message }] }, '指示を追加しました');
                  setInstruction('');
                }}>
                <TextField fullWidth size="small" label="追加の指示" value={instruction} onChange={event => setInstruction(event.target.value)} />
                <Button type="submit" variant="contained" disabled={!instruction.trim()}>送信</Button>
              </Stack>}
            </Stack>
          </Paper>
          <Paper component="section" aria-labelledby="session-runtime" variant="outlined"
            sx={{ ...pane, gridColumn: { md: '2', lg: 'auto' } }}>
            <Stack spacing={1.5}>
              <Typography id="session-runtime" component="h2" variant="h6">実行情報</Typography>
              <Box><IssueStateChip state={selected.state} /></Box>
              <Typography component="h3" variant="subtitle2" sx={{ overflowWrap: 'anywhere' }}>{selected.id}</Typography>
              <Box component="dl" sx={{
                display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: '8px 12px', m: 0,
                '& dd': { m: 0, overflowWrap: 'anywhere' },
              }}>
                {[
                  ['エージェント', agentNames[selected.agent]],
                  ['設定モデル', selected.configuredModel],
                  ['起動モデル', selected.launchedModel ?? '未取得'],
                  ['確認済みモデル', selected.confirmedModel ?? '未確認'],
                  ['推論強度', selected.effort ?? '未設定'],
                  ['開始', formatDateTimeJst(selected.startedAt)],
                  ['終了', selected.endedAt ? formatDateTimeJst(selected.endedAt) : '—'],
                  ['経過', formatDuration(selected.elapsedSeconds)],
                  ['ブランチ', selected.branch],
                  ['Worktree', selected.worktreePath],
                ].map(([label, value]) => (
                  <Box key={label} sx={{ display: 'contents' }}>
                    <Typography component="dt" variant="body2" color="text.secondary">{label}</Typography>
                    <Typography component="dd" variant="body2">{value}</Typography>
                  </Box>
                ))}
              </Box>
              <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap' }}>
                <Button variant="outlined" disabled={!selected.supportsPause || selected.state !== 'running'}
                  onClick={() => onUpdate({ ...selected, state: 'paused' }, 'セッションを一時停止しました')}>一時停止</Button>
                <Button variant="outlined" disabled={!selected.supportsResume || !selected.nativeResumeAvailable || selected.state !== 'paused' || Boolean(resumeReason)}
                  onClick={() => onUpdate({ ...selected, state: 'running', endedAt: null }, '同じセッションを再開しました')}>同じセッションを再開</Button>
                <Button variant="outlined" color="error" disabled={!selected.supportsCancel || !['running', 'paused'].includes(selected.state)}
                  onClick={() => setConfirmCancel(true)}>中止</Button>
              </Stack>
              {selected.unsupportedNote && <Alert severity="info">{selected.unsupportedNote}</Alert>}
              {resumeReason && <Alert severity="info">{resumeReason}</Alert>}
              {!selected.nativeResumeAvailable && <Typography variant="body2">このセッションは同じエージェントで再開できません。</Typography>}
              {!selected.supportsInstruction && <Typography variant="body2">このエージェントは指示の追加に対応していません。</Typography>}
              <Typography component="h3" variant="h6">ログ</Typography>
              <WorkTable label="ログ" columns={['日時', 'レベル', '送信元', '内容']} empty={!selected.logs.length}>
                {selected.logs.map(entry => <TableRow key={entry.id}>
                  <TableCell>{formatDateTimeJst(entry.at)}</TableCell><TableCell>{entry.level}</TableCell>
                  <TableCell>{entry.source}</TableCell><TableCell>{entry.message}</TableCell>
                </TableRow>)}
              </WorkTable>
              <Typography component="h3" variant="h6">再開・引き継ぎ履歴</Typography>
              <WorkTable label="再開・引き継ぎ履歴" columns={['開始', '終了', 'エージェント', 'モデル', '再開方法', '内容']} empty={!selected.history.length}>
                {selected.history.map(entry => <TableRow key={entry.id}>
                  <TableCell>{formatDateTimeJst(entry.startedAt)}</TableCell><TableCell>{formatDateTimeJst(entry.endedAt)}</TableCell>
                  <TableCell>{agentNames[entry.agent]}</TableCell><TableCell>{entry.model}</TableCell>
                  <TableCell>{historyModes[entry.handoffMode]}</TableCell><TableCell>{entry.note}</TableCell>
                </TableRow>)}
              </WorkTable>
            </Stack>
          </Paper>
          <Dialog open={confirmCancel} onClose={() => setConfirmCancel(false)} aria-labelledby="cancel-session-title">
            <DialogTitle id="cancel-session-title">セッションを中止しますか？</DialogTitle>
            <DialogContent>Worktreeと実行履歴は保持されます。</DialogContent>
            <DialogActions>
              <Button autoFocus onClick={() => setConfirmCancel(false)}>戻る</Button>
              <Button color="error" onClick={() => {
                onUpdate({ ...selected, state: 'failed', endedAt: new Date().toISOString() }, 'セッションを中止しました');
                setConfirmCancel(false);
              }}>中止する</Button>
            </DialogActions>
          </Dialog>
        </>
      )}
    </Box>
  );
}
