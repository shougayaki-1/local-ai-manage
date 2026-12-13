import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { Checkpoint, RunSpec, Verification } from '../model.ts';
import type { IndependentReview, ReviewDiff } from './actions-contract.ts';
import { articles } from './brief-articles.ts';
import { cases, exactArtifact, type Article, type BriefView, type Disposition } from './brief-catalog.ts';
import { samples } from './review-samples.ts';
import { matchingRecord } from './synthetic-review.ts';

export type Subject = {
  repositoryId: string; spec: RunSpec; seal: Checkpoint; artifact: ReviewDiff | null;
  verification: Verification; independent: IndependentReview | null;
};
type Draft = {
  author: 'synthetic-implementer-v1'; target: string; contentHash: string; article: Article;
};
type Confirmation = {
  by: 'synthetic-explanation-reviewer-v1'; verdict: 'consistent';
  target: string; contentHash: string; validUntil: number;
};
export type StoredBrief = { draft: Draft; confirmation: Confirmation | null };
export type StoredDisposition = {
  actor: 'local-human-reviewer'; state: Disposition; target: string; decidedAt: number;
};

const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');

// Include the entire sealed checkpoint, committed verifier result (including
// evidenceRef), checkout identity, exact artifact bytes, policy and expiry.
// This digest is not a credential; only the fixture's local writer saves it.
export function subjectId(s: Subject) {
  return hash(JSON.stringify(['review/v1', s.repositoryId, s.spec, s.seal, s.artifact, s.verification, s.independent]));
}

export function boundDecision(subject: Subject, value: StoredDisposition, at: number) {
  return (value.state === 'held' || value.state === 'changes_requested') && Number.isSafeInteger(value.decidedAt)
    && value.decidedAt >= 0 && value.decidedAt <= at && value.decidedAt < subject.spec.expiresAt
    && equal(value, { state: value.state, actor: 'local-human-reviewer',
      target: subjectId(subject), decidedAt: value.decidedAt });
}

function sampleMatches(png: string, digest: string) {
  if (!png.length || png.length > 32768) return false;
  const bytes = Buffer.from(png, 'base64');
  return bytes.length >= 24 && bytes.toString('base64') === png && bytes.toString('hex', 0, 8) === '89504e470d0a1a0a'
    && bytes.readUInt32BE(16) === 288 && bytes.readUInt32BE(20) === 96 && hash(bytes) === digest;
}

// This emulates a structured author submission, not an LLM or permission.
// The author cannot set a verdict or submit an arbitrary URL on the HTTP port.
export function authorDraft(s: Subject): Draft | null {
  const row = cases.find(c => exactArtifact(c, s.artifact));
  if (!row) return null;
  const article = structuredClone(articles[row.id]);
  return { author: 'synthetic-implementer-v1', target: subjectId(s), contentHash: hash(JSON.stringify(article)), article };
}

// Separate pre-authored editor role. An accepted code review is not equivalent
// to an accurate explanation: e.g. a report describing a failed check can be
// accurate, and a passing change with an unchecked report must not show one.
export function confirmDraft(s: Subject, draft: Draft): Confirmation | null {
  const { verification, seal, spec, artifact } = s;
  const record = matchingRecord(spec, seal, verification, s.independent);
  const row = cases.find(c => exactArtifact(c, artifact));
  if (!row || !record || !artifact || s.repositoryId !== String(101 + row.ordinal)
    || !equal(artifact, { ...row.diff, checkpointId: seal.id })
    || 'sha256:' + hash(artifact.body) !== artifact.digest
    || !equal(draft, authorDraft(s)) || row.contentHash !== draft.contentHash) return null;
  const { before, after, image } = draft.article;
  const lines = artifact.body.split('\n');
  const pair = samples[row.id];
  if (lines[4] !== '-' + before || lines[5] !== '+' + after || image.id !== row.id
    || hash(before + '\n') !== artifact.base || hash(after + '\n') !== artifact.head
    || !sampleMatches(pair.before.png, image.before) || !sampleMatches(pair.after.png, image.after)) return null;
  return { by: 'synthetic-explanation-reviewer-v1', verdict: 'consistent', target: draft.target,
    contentHash: draft.contentHash, validUntil: record.validUntil };
}

// Recompute from committed data every time. Never sign at read time, expose a
// stored article directly or substitute a fresh witness for a missing one.
export function briefStatus(s: Subject, saved: StoredBrief | null | undefined, at: number): BriefView {
  if (!saved) return { status: 'not_generated' };
  const { draft, confirmation } = saved;
  if (!draft || at >= s.spec.expiresAt || !equal(draft, authorDraft(s))) return { status: 'stale' };
  if (confirmation === null) return { status: 'unverified' };
  const expected = confirmDraft(s, draft);
  if (!expected || !equal(saved, { draft, confirmation: expected })) return { status: 'stale' };
  return { status: 'verified', id: draft.article.image.id, contentHash: expected.contentHash,
    verificationId: s.independent!.verificationId, validUntil: expected.validUntil };
}
