import { LinearProgress, Stack, Typography } from '@mui/material';
import { formatDateTimeJst } from '../i18n/ja.ts';
import type { AgentQuotaInfo } from '../types/v2.ts';

export function QuotaSummary({ quota, connected, agentName }: {
  quota: AgentQuotaInfo;
  connected: boolean;
  agentName: string;
}) {
  return (
    <Stack spacing={0.5}>
      <Typography variant="body2">{quota.remainingLabel}</Typography>
      {quota.usedPercent !== null && (
        <LinearProgress variant="determinate" value={quota.usedPercent} aria-label={`${agentName}の観測時の利用率`} />
      )}
      {(quota.stale || (!connected && quota.observedAt)) && (
        <Typography color="warning.main" variant="caption">古い情報</Typography>
      )}
      <Typography variant="caption" color="text.secondary">
        リセット {formatDateTimeJst(quota.resetAt)}{quota.observedAt && ` ・ 観測 ${formatDateTimeJst(quota.observedAt)}`}
      </Typography>
    </Stack>
  );
}
