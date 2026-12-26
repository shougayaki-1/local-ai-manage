import { Box, Stack, TextField, Typography } from '@mui/material';
import { historyLimit } from '../../../src/v2/runtime-status/contract.ts';
import { detailLimit, type DetailView } from '../../../src/v2/runtime-status/detail-contract.ts';
import { instant } from './presentation.ts';

const labels: Record<DetailView['events'][number]['kind'], string> = {
  session: 'セッション記録', progress: '進捗報告', quota: '利用枠の観測', complete: '終了報告',
};

export function SessionReport({ showCheck, view, filter, onFilter }: {
  showCheck: boolean; view: DetailView; filter: string; onFilter: (value: string) => void;
}) {
  const { events, omitted, verification } = view;
  const last = events.at(-1);
  const rows = filter ? events.filter(event => event.kind === filter) : events;
  const sources = [
    ['会話本文', view.conversation], ['ツールの入出力', view.tools], ['検証ログ', verification.log],
  ] as const;
  return <Stack component="section" aria-label="実行記録の詳細" spacing={1.5}
    sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
    <Typography component="h3">実行記録の詳細</Typography>
    <Box sx={{ borderLeft: 3, borderColor: 'primary.main', pl: 1.5 }}>
      <Typography variant="body2">
        <strong>終了報告</strong>　{last?.kind === 'complete' ? last.summary : 'まだ届いていません。'}
      </Typography>
      <Typography variant="body2"><strong>差分の検証</strong>　{verification.summary}</Typography>
      {showCheck && verification.copyTarget && <Box component="section" aria-label="保存済みの合成検証">
        <Typography variant="body2"><strong>合成検証の対象</strong>　{verification.copyTarget}.txt</Typography>
        <Typography variant="body2">artifact-integrity　変更前・変更後・保存差分のハッシュが一致</Typography>
        <Typography variant="body2">copy-check　末尾の改行を含む指定文言と{verification.status === 'passed' ? '一致' : '不一致'}</Typography>
      </Box>}
      <Typography variant="body2" color="text.secondary">
        {sources.every(([, status]) => status === 'unavailable')
          ? 'この環境では会話本文、ツールの入出力、検証ログは未取得です。'
          : sources.map(([name, status]) => name + 'は' + (status === 'omitted' ? '省略' : '未取得')).join('、') + '。'}
      </Typography>
    </Box>
    <Typography variant="body2" color="text.secondary">
      概要は直近{historyLimit}件まで、詳細は直近{detailLimit}件までを要約付きで表示します。記録順・日本時間。
      {omitted > 0 && '先頭の' + omitted + '件を省略しています。'}
    </Typography>
    <Stack direction="row" sx={{ flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
      <TextField size="small" select label="詳細の種類" value={filter} onChange={e => onFilter(e.target.value)}
        sx={{ minWidth: 0, flex: '1 1 170px' }}
        slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}>
        <option value="">すべての種類</option>
        {Object.entries(labels).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
      </TextField>
      <Typography role="status" variant="body2">{events.length}件中 {rows.length}件を表示</Typography>
    </Stack>
    {rows.length ? <Box component="ol" sx={{ listStyle: 'none', p: 0, mb: 0 }}>
      {rows.map(event => <Box component="li" key={event.sequence}
        sx={{ py: 1, borderTop: 1, borderColor: 'divider' }}>
        <Stack direction="row" sx={{ flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 1 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>#{event.sequence} {labels[event.kind]}</Typography>
          <Typography variant="caption" color="text.secondary">{instant(event.occurredAt)}</Typography>
        </Stack>
        <Typography variant="body2">{event.summary}</Typography>
      </Box>)}
    </Box> : <Typography variant="body2">{events.length
      ? '表示範囲にこの種類の記録はありません。' : '今回の実行にはまだ記録がありません。'}</Typography>}
  </Stack>;
}
