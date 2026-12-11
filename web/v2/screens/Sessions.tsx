import { useState } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Link, Stack, TableCell, TableRow, TextField, Typography } from '@mui/material';
import { DetailDialog } from '../components/DetailDialog.tsx';
import { IssueStateChip } from '../components/StatusChip.tsx';
import { WorkTable } from '../components/WorkTable.tsx';
import { agentNames, effectiveModel, issueUrl } from '../format.ts';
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
  const [selectedId, setSelectedId] = useState(initialId);
  const [instruction, setInstruction] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const selected = sessions.find(session => session.id === selectedId);
  const resumeReason = selected?.state === 'paused' ? canResume(selected) : '';
  return (
    <>
      <WorkTable label="セッション一覧" columns={['セッション', '状態', 'リポジトリ', 'Issue', 'エージェント', 'モデル', '推論強度', '開始', '終了', '経過']} empty={!sessions.length}>
        {sessions.map(session => (
          <TableRow hover key={session.id}>
            <TableCell><Button onClick={() => { setSelectedId(session.id); setInstruction(''); }}>{session.id}</Button></TableCell>
            <TableCell><IssueStateChip state={session.state} /></TableCell>
            <TableCell>{session.repo}</TableCell><TableCell>#{session.issueNumber}</TableCell>
            <TableCell>{agentNames[session.agent]}</TableCell><TableCell>{effectiveModel(session)}</TableCell>
            <TableCell>{session.effort ?? '未設定'}</TableCell><TableCell>{formatDateTimeJst(session.startedAt)}</TableCell>
            <TableCell>{session.endedAt ? formatDateTimeJst(session.endedAt) : '—'}</TableCell>
            <TableCell>{formatDuration(session.elapsedSeconds)}</TableCell>
          </TableRow>
        ))}
      </WorkTable>
      {selected && (
        <DetailDialog title={selected.id} onClose={() => setSelectedId(undefined)}>
          <Stack spacing={1.5}>
            <Stack direction="row" useFlexGap sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
              <IssueStateChip state={selected.state} />
              <Link href={issueUrl(selected.repo, selected.issueNumber)}>#{selected.issueNumber} {selected.issueTitle}</Link>
            </Stack>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>Worktree　{selected.worktreePath} · {selected.branch}</Typography>
            <Typography variant="body2">設定モデル　{selected.configuredModel} ／ 起動モデル　{selected.launchedModel ?? '未取得'} ／ 確認済みモデル　{selected.confirmedModel ?? '未確認'}</Typography>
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
            <Typography component="h3" variant="h6">メッセージ</Typography>
            <WorkTable label="メッセージ" columns={['日時', '送信元', '内容']} empty={!selected.messages.length}>
              {selected.messages.map(message => <TableRow key={message.id}>
                <TableCell>{formatDateTimeJst(message.at)}</TableCell><TableCell>{roleNames[message.role]}</TableCell>
                <TableCell sx={{ whiteSpace: 'pre-wrap !important', overflowWrap: 'anywhere', minWidth: 180 }}>{message.text}</TableCell>
              </TableRow>)}
            </WorkTable>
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
        </DetailDialog>
      )}
    </>
  );
}
