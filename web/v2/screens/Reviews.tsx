import { useState } from 'react';
import { Alert, Box, Button, Checkbox, FormControlLabel, Link, Stack, TableCell, TableRow, Typography } from '@mui/material';
import { DetailDialog } from '../components/DetailDialog.tsx';
import { ApprovalCategoryChip, ReviewStatusChip } from '../components/StatusChip.tsx';
import { WorkTable } from '../components/WorkTable.tsx';
import { MONOSPACE_FONT } from '../theme.ts';
import { APPROVAL_CATEGORY_LABELS, formatDateTimeJst } from '../i18n/ja.ts';
import type { ReviewItem } from '../types/v2.ts';

const checkLabels = { passed: '成功', failed: '失敗', skipped: 'スキップ', not_run: '未実施' };

export function Reviews({ initialId, reviews, onUpdate }: {
  initialId?: string;
  reviews: ReviewItem[];
  onUpdate: (review: ReviewItem, notice: string) => void;
}) {
  const [selectedId, setSelectedId] = useState(initialId);
  const [scope, setScope] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [validationNote, setValidationNote] = useState('');
  const selected = reviews.find(review => review.id === selectedId);
  const canApprove = selected?.status === 'pending' && !selected.diffStale &&
    selected.checks.length > 0 && selected.checks.every(check => check.status === 'passed') &&
    selected.approvalCategories.every(category => scope.includes(category));
  return (
    <>
      <WorkTable label="レビュー一覧" columns={['PR', 'リポジトリ', 'Issue', '状態', '承認範囲', '更新日時']}>
        {reviews.map(review => (
          <TableRow key={review.id} hover>
            <TableCell sx={{ whiteSpace: 'normal !important', minWidth: 190 }}><Button sx={{ textAlign: 'left' }} onClick={() => { setSelectedId(review.id); setScope([]); setValidationNote(''); }}>#{review.prNumber} {review.prTitle}</Button></TableCell>
            <TableCell>{review.repo}</TableCell><TableCell>#{review.issueNumber}</TableCell>
            <TableCell><ReviewStatusChip status={review.status} />{review.diffStale && <Typography variant="caption" component="div" color="warning.main">差分が古い</Typography>}</TableCell>
            <TableCell><Stack direction="row" useFlexGap sx={{ gap: 0.5, flexWrap: "wrap", minWidth: 116 }}>
              {review.approvalCategories.map(category => <ApprovalCategoryChip key={category} category={category} />)}
            </Stack></TableCell>
            <TableCell>{formatDateTimeJst(review.updatedAt)}</TableCell>
          </TableRow>
        ))}
      </WorkTable>
      {selected && (
        <DetailDialog wide title={`PR #${selected.prNumber} ${selected.prTitle}`} onClose={() => setSelectedId(undefined)}>
          <Stack spacing={1.5}>
            <Stack direction="row" sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
              <ReviewStatusChip status={selected.status} />
              <Link href={selected.prUrl}>GitHubでPRを開く</Link>
              {selected.isDraft && <Typography variant="body2">Draft</Typography>}
            </Stack>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
              {selected.baseBranch} ({selected.baseSha}) ← {selected.headBranch} ({selected.headSha})
            </Typography>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>差分ダイジェスト　{selected.diffDigest}</Typography>
            {selected.diffStale && <Alert severity="warning">表示中の差分は古いため承認できません。</Alert>}
            <Typography component="h3" variant="h6">変更差分</Typography>
            {selected.files.map(file => (
              <Box key={file.path}>
                <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{file.path}　+{file.additions} / −{file.deletions}</Typography>
                <Box component="pre" tabIndex={0} aria-label={`${file.path} の差分`} sx={{
                  overflowX: 'auto', bgcolor: 'action.hover', border: 1, borderColor: 'divider',
                  p: { xs: 1, sm: 2 }, m: 0, fontFamily: MONOSPACE_FONT, fontSize: 13, lineHeight: 1.65,
                }}>{file.hunks.join('\n')}</Box>
              </Box>
            ))}
            <Typography component="h3" variant="h6">検証結果</Typography>
            <WorkTable label="検証結果" columns={['検証', '状態', '内容']} empty={!selected.checks.length}>
              {selected.checks.map(check => <TableRow key={check.name}>
                <TableCell>{check.name}</TableCell><TableCell>{checkLabels[check.status]}</TableCell><TableCell>{check.summary}</TableCell>
              </TableRow>)}
            </WorkTable>
            {selected.approval && <Alert severity="success">
              表示中の差分を承認しました{selected.approval.categories.length > 0
                ? `（${selected.approval.categories.map(category => APPROVAL_CATEGORY_LABELS[category] ?? category).join('、')}）`
                : ''}。
            </Alert>}
            {selected.reviewNotes.map(note => <Typography key={note} variant="body2">{note}</Typography>)}
            {selected.status === 'pending' && (
              <>
                <Box component="fieldset" sx={{ border: 1, borderColor: 'divider', borderRadius: 1, m: 0, minWidth: 0 }}>
                  <Typography component="legend" variant="subtitle2">承認範囲</Typography>
                  {selected.approvalCategories.map(category => (
                    <FormControlLabel key={category} label={APPROVAL_CATEGORY_LABELS[category] ?? category}
                      control={<Checkbox size="small" checked={scope.includes(category)} disabled={selected.diffStale || checking}
                        onChange={event => setScope(event.target.checked ? [...scope, category] : scope.filter(value => value !== category))} />} />
                  ))}
                  {!selected.approvalCategories.length && <Typography variant="body2">追加の承認項目はありません。</Typography>}
                </Box>
                {!selected.diffStale && !selected.checks.every(check => check.status === 'passed') &&
                  <Alert severity="info">承認にはすべての検証の成功が必要です。</Alert>}
                <Stack direction="row" useFlexGap sx={{ gap: 1, flexWrap: 'wrap' }}>
                  <Button variant="contained" disabled={!canApprove || checking}
                    onClick={() => onUpdate({
                      ...selected, status: 'approved', updatedAt: new Date().toISOString(),
                      approval: { baseSha: selected.baseSha, headSha: selected.headSha, diffDigest: selected.diffDigest, categories: [...scope] },
                    }, '差分を承認しました')}>承認</Button>
                  <Button variant="outlined" color="error" disabled={checking}
                    onClick={() => onUpdate({ ...selected, status: 'rejected', updatedAt: new Date().toISOString() }, 'レビューを却下しました')}>却下</Button>
                  <Button variant="outlined" loading={checking} onClick={async () => {
                    setChecking(true);
                    setValidationNote('');
                    try {
                      await new Promise(resolve => setTimeout(resolve, 400));
                      setValidationNote('デモの検証結果を再表示しました。');
                    } finally {
                      setChecking(false);
                    }
                  }}>再検証</Button>
                </Stack>
                {checking && <Typography role="status" variant="body2">検証結果を読み込み中…</Typography>}
                {validationNote && <Alert severity="info">{validationNote}</Alert>}
              </>
            )}
          </Stack>
        </DetailDialog>
      )}
    </>
  );
}
