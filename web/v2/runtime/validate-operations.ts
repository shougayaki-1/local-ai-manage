import type { ActionOption } from '../../../src/v2/runtime-status/actions-contract.ts';
import type { RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import { exactDiff } from '../../../src/v2/runtime-status/decode-actions.ts';

const needsDiff = (o: ActionOption) => ['verify', 'approve', 'publish', 'handoff'].includes(o.kind);

/** Additional presentation vetoes, never a substitute for server authorization. */
export function blocked(s: RuntimeSnapshot, o: ActionOption, now = Date.now()) {
  if (!o.available || o.reason !== null) return o.reason ?? 'unsupported';
  if (needsDiff(o) && !exactDiff(s, o)) return 'evidence_required';
  if (o.kind === 'approve' || o.kind === 'publish') {
    const review = s.reviews.find(r => r.taskId === o.taskId);
    if (review?.verification !== 'passed') return 'verification_required';
    if (review.draftPrId) return 'already_complete';
    if (o.kind === 'publish') {
      if (review.approval !== 'granted') return 'approval_required';
      if (review.approvalExpiresAt === null || review.approvalExpiresAt <= now) return 'approval_expired';
    }
  }
  return null;
}
