import Chip from '@mui/material/Chip';
import type { ChipProps } from '@mui/material/Chip';
import type { IssueState, PriorityLevel, ReviewItem } from '../types/v2.ts';
import {
  APPROVAL_CATEGORY_LABELS,
  ISSUE_STATE_LABELS,
  REVIEW_STATUS_LABELS,
} from '../i18n/ja.ts';

const ISSUE_STATE_COLORS: Record<IssueState, ChipProps['color']> = {
  queued: 'default',
  running: 'primary',
  rate_limited: 'warning',
  paused: 'default',
  approval_required: 'warning',
  failed: 'error',
  review: 'info',
  completed: 'success',
  blocked: 'error',
  unknown: 'default',
};

export function IssueStateChip({ state }: { state: IssueState }) {
  return (
    <Chip
      label={ISSUE_STATE_LABELS[state]}
      color={ISSUE_STATE_COLORS[state]}
      variant={state === 'paused' || state === 'unknown' ? 'outlined' : 'filled'}
      size="small"
    />
  );
}

const PRIORITY_COLORS: Record<PriorityLevel, ChipProps['color']> = {
  P0: 'error',
  P1: 'warning',
  P2: 'info',
  P3: 'default',
};

export function PriorityChip({ priority }: { priority: PriorityLevel }) {
  return (
    <Chip
      label={priority}
      color={PRIORITY_COLORS[priority]}
      variant="outlined"
      size="small"
    />
  );
}

const REVIEW_COLORS: Record<ReviewItem['status'], ChipProps['color']> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'error',
  changes_requested: 'info',
};

export function ReviewStatusChip({ status }: { status: ReviewItem['status'] }) {
  return (
    <Chip
      label={REVIEW_STATUS_LABELS[status]}
      color={REVIEW_COLORS[status]}
      size="small"
    />
  );
}

export function ApprovalCategoryChip({ category }: { category: string }) {
  return (
    <Chip
      label={APPROVAL_CATEGORY_LABELS[category] ?? category}
      color="warning"
      variant="outlined"
      size="small"
    />
  );
}
