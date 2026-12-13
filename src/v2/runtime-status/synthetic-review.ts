import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { sameDiff, sameScope, sameWorktree } from '../authority.ts';
import type { Checkpoint, RunSpec, Verification } from '../model.ts';
import { previewDiffs, type IndependentReview } from './actions-contract.ts';

// Pre-authored decisions by the fixture's *separate* reviewer role. These are
// test data, NOT a service, a claim that another AI reviewed the work, or a
// human permission. The copy verifier does not compute a review verdict.
// A successful verification for any other scope, head, or verifier has NO
// corresponding decision. UUIDs refer only to this local synthetic catalog.
const reports = [
  { ordinal: 2, serial: 2, diff: previewDiffs[0], verdict: 'accepted',
    verificationId: 'd09c007ce555389e428c15cb970d35060d02e296e617b10f3cf014c24d5c6daa' },
  { ordinal: 7, serial: 7, diff: previewDiffs[1], verdict: 'rejected',
    verificationId: '8d5eb475975f61fc670285f48f9d7f933cdb5f5528e93bbbbc83edb3d68389a2' },
  { ordinal: 18, serial: 2000, diff: previewDiffs[2], verdict: 'accepted',
    verificationId: 'b04e9bf4263b12f996eb0ef2614e2a3dcb81b4fc20503cf0f3ad60ad7b2dc801' },
] as const;
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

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
