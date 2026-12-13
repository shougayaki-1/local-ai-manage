import { useState } from 'react';
import { Box, Button, FormControlLabel, MenuItem, Paper, Stack, Switch, TextField, Typography } from '@mui/material';
import type { AppSettings, ThemeModeSetting } from '../types/v2.ts';

export function Settings({ settings, themeMode, onTheme, onSave, connected, onConnected }: {
  settings: AppSettings;
  themeMode: ThemeModeSetting;
  onTheme: (mode: ThemeModeSetting) => void;
  onSave: (settings: AppSettings) => void;
  connected: boolean;
  onConnected: (connected: boolean) => void;
}) {
  const [draft, setDraft] = useState(settings);
  function change<K extends keyof AppSettings>(key: K, value: AppSettings[K]) {
    setDraft(current => ({ ...current, [key]: value }));
  }
  return (
    <Box component="form" onSubmit={event => {
      event.preventDefault();
      onSave({ ...draft, themeMode });
    }} sx={{
      display: 'grid', gap: 2.5, alignItems: 'start',
      gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'minmax(0, 3fr) minmax(0, 2fr)' },
      gridTemplateAreas: { lg: '"execution display" "execution access" "save save"' },
    }}>
      <Paper variant="outlined" sx={{ p: { xs: 1.75, sm: 2.5 }, gridArea: { lg: "display" } }}>
        <Typography component="h2" variant="h6" sx={{ mb: 1.5 }}>表示</Typography>
        <Stack direction={{ xs: 'column', sm: 'row' }} sx={{ gap: 1.5 }}>
          <TextField select fullWidth size="small" label="テーマ" value={themeMode} onChange={event => onTheme(event.target.value as ThemeModeSetting)}>
            <MenuItem value="system">システムに合わせる</MenuItem><MenuItem value="light">ライト</MenuItem><MenuItem value="dark">ダーク</MenuItem>
          </TextField>
          <TextField select fullWidth size="small" label="表の行間" value={draft.density} onChange={event => change('density', event.target.value as AppSettings['density'])}>
            <MenuItem value="compact">狭い</MenuItem><MenuItem value="standard">標準</MenuItem>
          </TextField>
        </Stack>
      </Paper>
      <Paper variant="outlined" sx={{ p: { xs: 1.75, sm: 2.5 }, gridArea: { lg: "execution" } }}>
        <Typography component="h2" variant="h6" sx={{ mb: 1.5 }}>実行と利用枠</Typography>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'repeat(2, minmax(0, 1fr))' }, gap: 1.5 }}>
          <TextField select size="small" label="モデルの選び方" value={draft.modelSelectionPolicy}
            onChange={event => change('modelSelectionPolicy', event.target.value as AppSettings['modelSelectionPolicy'])}>
            <MenuItem value="fixed_project_default">プロジェクトの既定モデル</MenuItem>
            <MenuItem value="auto_approved">承認済みモデルから選ぶ</MenuItem>
          </TextField>
          <TextField select size="small" label="既定の推論強度" value={draft.defaultEffort}
            onChange={event => change('defaultEffort', event.target.value as AppSettings['defaultEffort'])}>
            {['low', 'medium', 'high', 'xhigh'].map(value => <MenuItem key={value} value={value}>{value}</MenuItem>)}
          </TextField>
          <TextField select size="small" label="利用上限に達したとき" value={draft.quotaExceededAction}
            onChange={event => change('quotaExceededAction', event.target.value as AppSettings['quotaExceededAction'])}>
            <MenuItem value="wait_same_pool">同じ利用枠の回復を待つ</MenuItem>
            <MenuItem value="prefer_independent_provider">別の利用枠を優先する</MenuItem>
            <MenuItem value="fallback_local_llm">ローカルモデルを使う</MenuItem>
          </TextField>
          <TextField select size="small" label="リセット時刻が不明なとき" value={draft.unknownResetBackoff}
            onChange={event => change('unknownResetBackoff', event.target.value as AppSettings['unknownResetBackoff'])}>
            <MenuItem value="exponential_jitter">間隔を段階的に延ばす</MenuItem>
            <MenuItem value="fixed_15m">15分後に再試行</MenuItem>
          </TextField>
          <TextField select size="small" label="全体の同時実行上限" value={draft.globalConcurrency}
            onChange={event => change('globalConcurrency', Number(event.target.value))}>
            {[1, 2, 3, 4].map(value => <MenuItem key={value} value={value}>{value}件</MenuItem>)}
          </TextField>
          <TextField select size="small" label="リポジトリごとの既定上限" value={draft.defaultRepoConcurrency}
            onChange={event => change('defaultRepoConcurrency', Number(event.target.value))}>
            {[1, 2, 3, 4].map(value => <MenuItem key={value} value={value}>{value}件</MenuItem>)}
          </TextField>
          <TextField select size="small" label="再試行の上限" value={draft.retryLimit}
            onChange={event => change('retryLimit', Number(event.target.value))}>
            {[0, 1, 2, 3].map(value => <MenuItem key={value} value={value}>{value}回</MenuItem>)}
          </TextField>
          <Stack>
            <FormControlLabel label="自動で再開" control={<Switch checked={draft.autoResumeEnabled}
              onChange={event => change('autoResumeEnabled', event.target.checked)} />} />
            <FormControlLabel label="追加のAPI課金を許可" control={<Switch checked={draft.allowExtraApiBilling}
              onChange={event => change('allowExtraApiBilling', event.target.checked)} />} />
          </Stack>
        </Box>
      </Paper>
      <Paper variant="outlined" sx={{ p: { xs: 1.75, sm: 2.5 }, gridArea: { lg: "access" } }}>
        <Typography component="h2" variant="h6" sx={{ mb: 1.5 }}>アクセスとWorker</Typography>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'repeat(2, minmax(0, 1fr))' }, gap: 1.5 }}>
          <TextField select size="small" label="実行時の書き込み" value={draft.executionSandbox}
            onChange={event => change('executionSandbox', event.target.value as AppSettings['executionSandbox'])}>
            <MenuItem value="workspace-write">Worktreeに書き込み可</MenuItem><MenuItem value="read-only">読み取り専用</MenuItem>
          </TextField>
          <TextField select size="small" label="実行時のネットワーク" value={draft.networkIsolation}
            onChange={event => change('networkIsolation', event.target.value as AppSettings['networkIsolation'])}>
            <MenuItem value="disabled_by_default">無効</MenuItem><MenuItem value="allow_approved_hosts">承認済みホストのみ</MenuItem>
          </TextField>
          <TextField select size="small" label="ダッシュボードの公開範囲" value={draft.bindScope}
            onChange={event => change('bindScope', event.target.value as AppSettings['bindScope'])}>
            <MenuItem value="loopback_only">この端末のみ</MenuItem><MenuItem value="tailscale_vpn">Tailscale内</MenuItem>
          </TextField>
          <FormControlLabel label="デモを未接続にする"
            control={<Switch checked={!connected} onChange={event => onConnected(!event.target.checked)} />} />
        </Box>
      </Paper>
      <Box sx={{ gridArea: { lg: "save" } }}><Button type="submit" variant="contained">保存</Button></Box>
    </Box>
  );
}
