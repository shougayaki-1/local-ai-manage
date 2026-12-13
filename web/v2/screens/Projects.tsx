import { useState } from 'react';
import { Alert, Button, Chip, Stack, TableCell, TableRow, Typography } from '@mui/material';
import { DetailDialog } from '../components/DetailDialog.tsx';
import { WorkTable } from '../components/WorkTable.tsx';
import { agentNames } from '../format.ts';
import { formatDateTimeJst, VERIFICATION_POLICY_LABELS } from '../i18n/ja.ts';
import type { ProjectItem } from '../types/v2.ts';

export function Projects({ projects, runningByProject, onUpdate }: {
  projects: ProjectItem[];
  runningByProject: Record<string, number>;
  onUpdate: (project: ProjectItem, notice: string) => void;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [validated, setValidated] = useState(false);
  const selected = projects.find(project => project.id === selectedId);
  return (
    <>
      <WorkTable label="プロジェクト一覧" columns={['リポジトリ', '登録状態', '実行状態', '既定ブランチ', 'エージェント', 'モデル', '推論強度', '同時実行', '検証方針']}>
        {projects.map(project => (
          <TableRow key={project.id} hover>
            <TableCell><Button onClick={() => { setSelectedId(project.id); setValidated(false); }}>{project.repo}</Button></TableCell>
            <TableCell><Chip label={project.registryValid ? '検証済み' : '要確認'}
              color={project.registryValid ? 'success' : 'warning'} variant="outlined" /></TableCell>
            <TableCell><Chip label={!project.enabled ? '無効' : project.paused ? '一時停止' : '有効'} variant="outlined" /></TableCell>
            <TableCell>{project.defaultBranch}</TableCell><TableCell>{agentNames[project.defaultAgent]}</TableCell>
            <TableCell>{project.defaultModel}</TableCell><TableCell>{project.defaultEffort}</TableCell>
            <TableCell>{runningByProject[project.id] ?? 0} / {project.maxConcurrency}件</TableCell>
            <TableCell>{VERIFICATION_POLICY_LABELS[project.verificationPolicy]}</TableCell>
          </TableRow>
        ))}
      </WorkTable>
      {selected && (
        <DetailDialog title={selected.repo} onClose={() => setSelectedId(undefined)}>
          <Stack spacing={1.5}>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>ローカルの場所　{selected.localPath}</Typography>
            <Typography variant="body2">承認済みの検証　{selected.approvedChecks.join(' / ')}</Typography>
            <Typography variant="body2">最終同期　{formatDateTimeJst(selected.lastSyncedAt)}</Typography>
            <Stack direction="row" useFlexGap spacing={1} sx={{ flexWrap: 'wrap' }}>
              <Button variant="outlined" onClick={() => setValidated(true)}>登録内容を検証</Button>
              <Button variant="outlined" disabled={!selected.enabled}
                onClick={() => onUpdate({ ...selected, paused: !selected.paused }, selected.paused ? '新規実行を再開しました' : '新規実行を一時停止しました')}>
                {selected.paused ? '新規実行を再開' : '新規実行を一時停止'}
              </Button>
              <Button variant="outlined" disabled={!selected.enabled && !selected.registryValid}
                onClick={() => onUpdate({ ...selected, enabled: !selected.enabled }, selected.enabled ? 'プロジェクトを無効にしました' : 'プロジェクトを有効にしました')}>
                {selected.enabled ? '無効にする' : '有効にする'}
              </Button>
            </Stack>
            {!selected.enabled && <Typography variant="body2">無効の間は新規実行を開始できません。</Typography>}
            {!selected.registryValid && <Alert severity="warning">登録内容の検証に合格すると有効にできます。</Alert>}
            {validated && <Alert severity={selected.registryValid ? 'success' : 'error'}>{selected.registryValidationNote}</Alert>}
          </Stack>
        </DetailDialog>
      )}
    </>
  );
}
