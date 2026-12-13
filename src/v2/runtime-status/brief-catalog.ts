import { previewDiffs, type ReviewDiff } from './actions-contract.ts';
import type { ProjectStatus, ReviewStatus, TaskStatus } from './contract.ts';

// Closed synthetic catalog. Neither an author nor an HTTP response can pass
// HTML, a file/URL, an image MIME type, or arbitrary prose to the renderer.
export type ArticleId = 'title' | 'link' | 'action';
export type Article = {
  subject: string; before: string; after: string; reason: string; effect: string;
  risk: string; checked: string; finding: string; outstanding: string;
  decision: string; suggestion: 'approve' | 'revise' | 'hold'; rationale: string;
  image: { kind: 'sample-png-pair'; id: ArticleId; before: string; after: string };
  flow?: { kind: 'process'; label: string; steps: string[] };
};
export type BriefView =
  | { status: 'not_generated' | 'unverified' | 'stale' }
  | { status: 'verified'; id: ArticleId; contentHash: string; verificationId: string; validUntil: number };
export type Disposition = 'held' | 'changes_requested';

// The case index and the editor's frozen article hashes are NOT derived from
// the text at runtime. Changing prose, order, a graphic or the evidence it
// describes requires a new independent fixture decision.
export const cases = [
  { id: 'title', title: '見出しの修正', ordinal: 2, serial: 2, diff: previewDiffs[0], verdict: 'accepted',
    contentHash: 'd3095ed763712fe1b85224fcf4dc656b4dcbf49d815a5f0e71c50609d3365dee',
    verificationId: 'd09c007ce555389e428c15cb970d35060d02e296e617b10f3cf014c24d5c6daa' },
  { id: 'link', title: 'リンクの文言', ordinal: 7, serial: 7, diff: previewDiffs[1], verdict: 'rejected',
    contentHash: '4d62f5f3ab1f5f592951b88c1d66ef6fba5c1bde38f87bc7c1f9f40a5cabe9b0',
    verificationId: '8d5eb475975f61fc670285f48f9d7f933cdb5f5528e93bbbbc83edb3d68389a2' },
  { id: 'action', title: '保存ボタンの文言', ordinal: 18, serial: 2000, diff: previewDiffs[2], verdict: 'accepted',
    contentHash: '85949e89a9768d685b342749234418db0577d65bb4cc9731d87dc813d3592799',
    verificationId: 'b04e9bf4263b12f996eb0ef2614e2a3dcb81b4fc20503cf0f3ad60ad7b2dc801' },
] as const;
export const fixtureId = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

export function sameBriefTarget(project: ProjectStatus, task: TaskStatus, review: ReviewStatus, at: number) {
  const b = review.brief;
  const proof = review.independent;
  if (!b || b.status !== 'verified' || !proof || b.validUntil <= at || b.validUntil !== proof.validUntil) return false;
  const row = cases.find(c => c.id === b.id);
  if (!row) return false;
  const { serial, ordinal, verdict, diff, contentHash, verificationId } = row;
  const issue = project.issues.find(i => i.id === task.issueId);
  return project.repositoryId === String(101 + ordinal) && project.repository === 'fixture/project-' + ordinal
    && project.id === fixtureId(750 + serial) && project.policyRevision === 2 && task.projectId === project.id
    && task.issueId === fixtureId(760 + serial) && issue?.title === row.title && issue.number === (ordinal === 18 ? 111 : 1)
    && task.id === fixtureId(740 + serial) && review.taskId === task.id && task.attempt?.id === fixtureId(770 + serial)
    && task.attempt.stage === 'implement' && task.checkpointId === fixtureId(3100 + ordinal)
    && review.checkpointId === task.checkpointId && proof.checkpointId === task.checkpointId
    && review.diff?.base === diff.base && review.diff.head === diff.head && review.diff.digest === diff.digest
    && proof.base === diff.base && proof.head === diff.head && proof.digest === diff.digest
    && proof.source === 'synthetic-independent-v1' && proof.verdict === verdict
    && review.verification === (verdict === 'accepted' ? 'passed' : 'failed')
    && proof.verificationId === verificationId && b.verificationId === verificationId && b.contentHash === contentHash;
}

export function exactArtifact(row: typeof cases[number], artifact: ReviewDiff | null): boolean {
  return artifact?.checkpointId === fixtureId(3100 + row.ordinal) && artifact.base === row.diff.base
    && artifact.head === row.diff.head && artifact.digest === row.diff.digest && artifact.body === row.diff.body;
}
