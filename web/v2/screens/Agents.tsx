import { useState } from 'react';
import { Alert, Button, LinearProgress, MenuItem, Stack, TableCell, TableRow, TextField, Typography } from '@mui/material';
import { DetailDialog } from '../components/DetailDialog.tsx';
import { WorkTable } from '../components/WorkTable.tsx';
import { AGENT_AUTH_LABELS, AGENT_RUNTIME_LABELS, formatDateTimeJst } from '../i18n/ja.ts';
import type { AgentItem } from '../types/v2.ts';

export function Agents({ agents, connected, onUpdate }: {
  agents: AgentItem[];
  connected: boolean;
  onUpdate: (agent: AgentItem, notice: string) => void;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [updating, setUpdating] = useState(false);
  const [observed, setObserved] = useState<string>();
  const selected = agents.find(agent => agent.id === selectedId);
  return (
    <Stack spacing={1.5}>
      <Stack direction="row" sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
        <Button variant="outlined" loading={updating} disabled={!connected} onClick={async () => {
          setUpdating(true);
          try {
            await new Promise(resolve => setTimeout(resolve, 400));
            setObserved(new Date().toISOString());
          } finally {
            setUpdating(false);
          }
        }}>状態を更新</Button>
        <Typography role="status" variant="body2" color="text.secondary">
          {updating ? '読み込み中…' : !connected ? '未接続のため更新できません' : observed ? `デモの表示を更新　${formatDateTimeJst(observed)}` : ''}
        </Typography>
      </Stack>
      {updating && <LinearProgress aria-label="エージェントの状態を読み込み中" />}
      <WorkTable label="エージェント一覧" columns={['エージェント', '状態', 'プロバイダー', 'アカウント', '認証', 'Worker', '利用枠', 'リセット', '観測日時']}>
        {agents.map(agent => (
          <TableRow hover key={agent.id}>
            <TableCell><Button onClick={() => setSelectedId(agent.id)}>{agent.name}</Button></TableCell>
            <TableCell>{AGENT_RUNTIME_LABELS[agent.runtimeStatus]}</TableCell>
            <TableCell>{agent.providerLabel}</TableCell><TableCell>{agent.accountAlias}</TableCell>
            <TableCell>{AGENT_AUTH_LABELS[agent.authStatus]}</TableCell>
            <TableCell>{agent.activeWorkers} / {agent.maxConcurrency}</TableCell>
            <TableCell>{(agent.quota.stale || !connected) && <Typography color="warning.main" variant="caption" component="div">古い情報</Typography>}{agent.quota.remainingLabel}</TableCell>
            <TableCell>{formatDateTimeJst(agent.quota.resetAt)}</TableCell>
            <TableCell>{formatDateTimeJst(agent.quota.observedAt)}</TableCell>
          </TableRow>
        ))}
      </WorkTable>
      {selected && (
        <DetailDialog title={selected.name} onClose={() => setSelectedId(undefined)}>
          <Stack spacing={1.5}>
            <Typography variant="body2">{selected.authDetail}</Typography>
            <Typography variant="body2">利用できるモデル　{selected.availableModels.join(' / ')}</Typography>
            <Typography variant="body2">推論強度　{selected.supportedEfforts.join(' / ') || '非対応'}</Typography>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>利用枠プール　{selected.quota.poolKey}</Typography>
            {selected.quota.usedPercent !== null && (
              <LinearProgress variant="determinate" value={selected.quota.usedPercent} aria-label="観測時の利用率" />
            )}
            {(selected.quota.stale || !connected) && <Alert severity="warning">利用枠の情報が古くなっています。</Alert>}
            <Typography variant="body2">{selected.quota.note}</Typography>
            <Typography variant="body2">{selected.capabilityNote}</Typography>
            <TextField select fullWidth size="small" label="同時実行上限" value={selected.maxConcurrency}
              onChange={event => onUpdate({ ...selected, maxConcurrency: Number(event.target.value) }, '同時実行上限を変更しました')}>
              {[1, 2, 3, 4].map(value => <MenuItem key={value} value={value}>{value}</MenuItem>)}
            </TextField>
            <TextField select fullWidth size="small" label="代替エージェント" value={selected.fallbackPolicy}
              onChange={event => onUpdate({ ...selected, fallbackPolicy: event.target.value as AgentItem['fallbackPolicy'] }, '代替エージェントの方針を変更しました')}>
              <MenuItem value="none">使わない</MenuItem>
              <MenuItem value="approved_local_only">承認済みのローカルモデルのみ</MenuItem>
            </TextField>
          </Stack>
        </DetailDialog>
      )}
    </Stack>
  );
}
