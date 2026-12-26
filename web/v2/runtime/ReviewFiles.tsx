import { Box, Stack, Typography } from '@mui/material';
import { useEffect, useState } from 'react';
import type { ActionMenu } from '../../../src/v2/runtime-status/actions-contract.ts';
import type { RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import { reviewFile } from '../../../src/v2/runtime-status/review-files.ts';
import { approval, verification } from './presentation.ts';

type Props = { s: RuntimeSnapshot; menu: ActionMenu | undefined; taskId: string };
type FileView = NonNullable<Awaited<ReturnType<typeof reviewFile>>>;

export function ReviewFiles({ s, menu, taskId }: Props) {
  const [checked, setChecked] = useState<(Props & { file: FileView }) | null>(null);
  useEffect(() => {
    if (!menu) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    void reviewFile(s, menu, taskId).then(file => {
      if (!active) return;
      if (!file) return setChecked(null);
      const remaining = file.validUntil - Date.now();
      if (remaining <= 0) return;
      setChecked({ s, menu, taskId, file });
      timer = setTimeout(() => setChecked(null), Math.min(remaining, 2147483647));
    });
    return () => { active = false; clearTimeout(timer); };
  }, [s, menu, taskId]);
  if (!menu || !checked || checked.menu !== menu || checked.taskId !== taskId
    || checked.file.validUntil <= Date.now()) return null;
  // A clock-only tick must not detach keyboard focus or collapse the
  // disclosure while the new frame is checked. Even a single expired fact
  // or a menu replacement removes the previous file immediately.
  if (checked.s !== s && (checked.s.cursor !== s.cursor || s.observedAt < checked.s.observedAt
    || JSON.stringify({ ...checked.s, observedAt: s.observedAt }) !== JSON.stringify(s))) return null;
  const f = checked.file;
  return <Stack role="group" aria-label="ファイル別の変更" spacing={1} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
    <Typography variant="subtitle2">合成差分 · <code>{f.name}</code> · 1行削除、1行追加</Typography>
    <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))', gap: 1 }}>
      {(['変更前', '変更後'] as const).map((label, i) =>
        <Box key={label} sx={{ borderLeft: 3, borderColor: i ? 'success.main' : 'error.main', pl: 1 }}>
          <Typography variant="caption">{label} · 1行目</Typography>
          <Typography component="div"><code>{i ? f.after : f.before}</code></Typography>
        </Box>)}
    </Box>
    <Typography variant="body2">copy-check · {verification[f.verification]}（指定文言「{f.wanted}」）</Typography>
    <Typography variant="body2">この差分の承認 · {approval[f.approval]}</Typography>
    <details>
      <summary>照合したSHA-256を表示</summary>
      <div>変更前（末尾LFを含む） <code>{f.base}</code></div>
      <div>変更後（末尾LFを含む） <code>{f.head}</code></div>
      <div>保存差分 <code>{f.digest}</code></div>
    </details>
  </Stack>;
}
