import { useState } from 'react';
import { Stack, TextField, Typography } from '@mui/material';
import type { SessionEvent, SessionStatus } from '../../../src/v2/runtime-status/contract.ts';
import { instant } from './presentation.ts';

const labels: Record<SessionEvent['kind'], string> = {
  session: 'セッション記録', progress: '進捗報告', quota: '利用枠の観測', complete: '終了報告',
};

export function SessionHistory({ session }: { session: SessionStatus }) {
  const [filter, setFilter] = useState('');
  const { history, lastSequence } = session;
  if (history === undefined) return <Typography variant="body2">今回の実行履歴は省略されています。</Typography>;
  if (!history) return <Typography variant="body2">今回の実行の履歴は確認できません。</Typography>;
  const omitted = lastSequence - history.length;
  const visible = history.filter(event => !filter || event.kind === filter);
  return <Stack component="section" aria-label="今回の実行履歴" spacing={1}>
    <Typography component="h3">今回の実行履歴</Typography>
    <Typography variant="body2" color="text.secondary">
      記録順・日本時間。終了報告の後も停止確認が必要です。
      {omitted > 0 && '直近' + history.length + '件のみ表示し、先頭' + omitted + '件を省略しています。'}
    </Typography>
    <TextField size="small" select label="履歴の種類" value={filter} onChange={e => setFilter(e.target.value)}
      slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}>
      <option value="">すべての種類</option>
      {Object.entries(labels).map(([kind, label]) => <option value={kind} key={kind}>{label}</option>)}
    </TextField>
    {visible.length ? <Stack component="ol" spacing={1} sx={{ listStyle: 'none', p: 0 }}>
      {visible.map(event => <Stack component="li" key={event.sequence} direction="row"
        sx={{ flexWrap: 'wrap', gap: 1, justifyContent: 'space-between' }}>
        <Typography variant="body2">#{event.sequence} {labels[event.kind]}</Typography>
        <Typography variant="body2" color="text.secondary">{instant(event.occurredAt)}</Typography>
      </Stack>)}
    </Stack> : <Typography variant="body2">表示範囲に該当する記録はありません。</Typography>}
  </Stack>;
}
