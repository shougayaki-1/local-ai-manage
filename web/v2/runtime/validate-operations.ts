import { reviewActions, reviewDecisions, type ActionMenu, type ActionOption, type IssueAdvice } from '../../../src/v2/runtime-status/actions-contract.ts';
import type { ReviewStatus, RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import { exactDiff } from '../../../src/v2/runtime-status/decode-actions.ts';

const needsDiff = (o: ActionOption) => reviewActions.some(kind => kind === o.kind);

export function reviewEvidence(review: ReviewStatus, advice: IssueAdvice | undefined, observedAt: number) {
  const independent = advice?.independent;
  if (!independent || independent.source !== 'synthetic-independent-v1' || advice.taskId !== review.taskId
    || !review.diff || independent.checkpointId !== review.checkpointId || independent.head !== review.diff.head
    || independent.base !== review.diff.base || independent.digest !== review.diff.digest
    || independent.validUntil <= observedAt) return null;
  return independent;
}

/** Additional presentation vetoes, never a substitute for server authorization.
 * The command path passes the current menu in addition to static snapshot checks. */
export function blocked(s: RuntimeSnapshot, o: ActionOption, now = Date.now(), menu?: ActionMenu) {
  if (!o.available || o.reason !== null) return o.reason ?? 'unsupported';
  if (needsDiff(o) && !exactDiff(s, o)) return 'evidence_required';
  if (needsDiff(o)) {
    const r = s.reviews.find(r => r.taskId === o.taskId);
    if (r?.disposition === 'held' && o.kind !== 'release_review') return 'decision_pending';
    if (r?.disposition === 'changes_requested' && o.kind !== 'withdraw_changes'
      && !(o.kind === 'handoff' && r.verification === 'failed')) return 'decision_pending';
    if (reviewDecisions.some(kind => kind === o.kind)) {
      if (!r?.independent || r.independent.validUntil <= Math.max(now, s.observedAt)) return 'review_required';
      if (r.approval === 'granted' || r.draftPrId) return 'already_complete';
      if (o.kind === 'release_review' && r.disposition !== 'held'
        || o.kind === 'withdraw_changes' && r.disposition !== 'changes_requested') return 'stale';
    }
  }
  if (o.kind === 'approve' || o.kind === 'publish') {
    const review = s.reviews.find(r => r.taskId === o.taskId);
    if (review?.verification !== 'passed') return 'verification_required';
    if (review.draftPrId) return 'already_complete';
    if (menu) {
      const advice = menu.advice?.find(a => a.taskId === o.taskId && a.issueId === o.issueId && a.projectId === o.projectId);
      if (menu.cursor !== s.cursor || advice?.optionId !== o.id
        || reviewEvidence(review, advice, Math.max(now, s.observedAt))?.verdict !== 'accepted') return 'review_required';
    }
    if (o.kind === 'publish') {
      if (review.approval !== 'granted') return 'approval_required';
      if (review.approvalExpiresAt === null || review.approvalExpiresAt <= now) return 'approval_expired';
    }
  }
  return null;
}
