import { useState } from 'react';
import { Box, Button, Chip, LinearProgress, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material';
import { DetailDialog } from '../components/DetailDialog.tsx';
import { QuotaSummary } from '../components/QuotaSummary.tsx';
import { MaterialSymbol } from '../components/MaterialSymbol.tsx';
import { ollamaShowcase } from '../data/fixtures.ts';
import { AGENT_AUTH_LABELS, AGENT_RUNTIME_LABELS, formatDateTimeJst } from '../i18n/ja.ts';
import type { AgentItem } from '../types/v2.ts';

export function Agents({ agents, connected, runningByAgent, onUpdate }: {
  agents: AgentItem[];
  connected: boolean;
  runningByAgent: Partial<Record<AgentItem['id'], number>>;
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
      <Box component="section" aria-label="エージェント一覧" sx={{
        display: 'grid', gap: 1.5,
        gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(3, minmax(0, 1fr))', xl: 'repeat(5, minmax(0, 1fr))' },
      }}>
        {agents.map(agent => (
          <Paper key={agent.id} variant="outlined" sx={{ p: 2, minWidth: 0, borderRadius: '24px' }}>
            <Stack spacing={1.25}>
              <Typography component="h2" variant="h6">{agent.name}</Typography>
              <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', gap: 0.5 }}>
                <Chip label={AGENT_RUNTIME_LABELS[agent.runtimeStatus]} color={agent.runtimeStatus === 'running' ? 'success' : 'default'} />
                <Chip label={AGENT_AUTH_LABELS[agent.authStatus]} variant="outlined" />
              </Stack>
              <Box>
                <Typography variant="body2">{agent.providerLabel}</Typography>
                <Typography variant="caption" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>{agent.accountAlias}</Typography>
              </Box>
              <Typography variant="body2">同時実行 {runningByAgent[agent.id] ?? 0} / {agent.maxConcurrency}件</Typography>
              <QuotaSummary quota={agent.quota} connected={connected} agentName={agent.name} />
              <Box><Button variant="outlined" aria-label={agent.name + 'の設定'} onClick={() => setSelectedId(agent.id)}>詳細・設定</Button></Box>
            </Stack>
          </Paper>
        ))}
      </Box>
      {agents.some(agent => agent.id === 'opencode') && agents.some(agent => agent.id === 'ollama') && (
        <Paper component="section" aria-labelledby="ollama-heading" variant="outlined" sx={{ p: { xs: 1.75, sm: 2.5 }, borderRadius: '24px' }}>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1.5 }}>
            <MaterialSymbol name="memory" size={24} />
            <Typography id="ollama-heading" component="h2" variant="h6">OpenCode + Ollama</Typography>
            <Chip label="構成例" size="small" />
          </Stack>
          <Box component="dl" sx={{
            display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(4, minmax(0, 1fr))' },
            m: 0, gap: 1.5,
          }}>
            {ollamaShowcase.map(({ label, value }) => (
              <Box key={label} sx={{ p: 1.5, bgcolor: 'm3.surfaceContainerLow', borderRadius: '16px' }}>
                <Typography component="dt" variant="caption" color="text.secondary">{label}</Typography>
                <Typography component="dd" variant="body2" sx={{ m: 0, overflowWrap: 'anywhere' }}>{value}</Typography>
              </Box>
            ))}
          </Box>
        </Paper>
      )}
      {selected && (
        <DetailDialog title={selected.name} onClose={() => setSelectedId(undefined)}>
          <Stack spacing={1.5}>
            <Typography variant="body2">{selected.authDetail}</Typography>
            <Typography variant="body2">利用できるモデル　{selected.authStatus === 'unauthenticated' ? '未接続' : selected.availableModels.join(' / ')}</Typography>
            <Typography variant="body2">推論強度　{selected.supportedEfforts.join(' / ') || '非対応'}</Typography>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>利用枠プール　{selected.quota.poolKey}</Typography>
            <QuotaSummary quota={selected.quota} connected={connected} agentName={selected.name} />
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
