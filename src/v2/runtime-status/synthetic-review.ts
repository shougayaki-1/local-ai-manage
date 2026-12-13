import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { sameDiff, sameScope, sameWorktree } from '../authority.ts';
import type { Checkpoint, RunSpec, Verification } from '../model.ts';
import type { IndependentReview } from './actions-contract.ts';
import { cases as reports, fixtureId as id } from './brief-catalog.ts';

// Pre-authored decisions by the fixture's *separate* reviewer role. These are
// test data, NOT a service, a claim that another AI reviewed the work, or a
// human permission. The copy verifier does not compute a review verdict.
// A successful verification for any other scope, head, or verifier has NO
// corresponding decision. UUIDs refer only to this local synthetic catalog.
export function syntheticRecord(spec: RunSpec, seal: Checkpoint, verification: Verification): IndependentReview | null {
  const report = reports.find(r => seal.id === id(3100 + r.ordinal));
  if (!report || seal.status !== 'sealed' || verification.checkpointId !== seal.id
    || !sameScope(seal.scope, verification.scope) || !sameScope(seal.scope, spec.scope)
    || !sameWorktree(seal.worktree, spec.worktree) || spec.attemptId !== seal.attemptId
    || !sameDiff(verification.diff, report.diff) || !sameDiff(seal.diff, report.diff)
    || seal.artifactDigest !== report.diff.digest || typeof verification.evidenceRef !== 'string'
    || createHash('sha256').update(verification.evidenceRef).digest('hex') !== report.verificationId) return null;
  const { ordinal, serial, diff: { base, head, digest }, verificationId, verdict } = report;
  if (spec.scope.projectId !== id(750 + serial) || spec.scope.issueId !== id(760 + serial)
    || spec.scope.taskId !== id(740 + serial) || spec.scope.policyRevision !== 2
    || spec.attemptId !== id(770 + serial) || spec.stage !== 'implement' || spec.intent.kind !== 'fresh'
    || spec.worktree.identity !== 'tree-' + ordinal || spec.worktree.gitCommonDirIdentity !== 'common-' + ordinal
    || verification.verdict !== (verdict === 'accepted' ? 'passed' : 'failed')) return null;
  return { source: 'synthetic-independent-v1', verdict, checkpointId: seal.id, base, head, digest,
    verificationId, validUntil: spec.expiresAt };
}

export function matchingRecord(spec: RunSpec, seal: Checkpoint, verification: Verification,
  stored?: IndependentReview | null): IndependentReview | null {
  const expected = syntheticRecord(spec, seal, verification);
  return expected && equal(expected, stored) ? expected : null;
}
