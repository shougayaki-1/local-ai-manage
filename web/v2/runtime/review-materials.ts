import type { ActionMenu } from '../../../src/v2/runtime-status/actions-contract.ts';
import type { RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import { exactArtifact, cases, sameBriefTarget, type Article } from '../../../src/v2/runtime-status/brief-catalog.ts';
import { exactDiff } from '../../../src/v2/runtime-status/decode-actions.ts';
import { reviewEvidence } from './validate-operations.ts';

export type CheckedArticle = { article: Article; before: string; after: string; contentHash: string };
const encode = (text: string) => new TextEncoder().encode(text);
async function hash(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
}

async function checkedImage(png: string, expected: string) {
  if (!png.length || png.length > 32768) return null;
  const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
  const header = new DataView(bytes.buffer);
  return bytes.length >= 24 && header.getUint32(0) === 0x89504e47 && header.getUint32(4) === 0x0d0a1a0a
    && header.getUint32(16) === 288 && header.getUint32(20) === 96 && await hash(bytes) === expected
    ? 'data:image/png;base64,' + png : null;
}

// Only authenticated, current menu entries with an exact artifact can select
// any sample. A mismatched/corrupt local asset loses only the explanation;
// the reviewer still has the original code and verification evidence.
export async function checkedArticles(s: RuntimeSnapshot, menu: ActionMenu) {
  const allowed = new Map<string, CheckedArticle>();
  if (s.readOnly || menu.cursor !== s.cursor) return allowed;
  for (const r of s.reviews) {
    const b = r.brief;
    if (b?.status !== 'verified') continue;
    const task = s.tasks.find(t => t.id === r.taskId);
    const project = s.projects.find(p => p.id === task?.projectId);
    const advice = menu.advice?.find(a => a.taskId === r.taskId);
    const now = Math.max(Date.now(), s.observedAt);
    if (!task || !project || !sameBriefTarget(project, task, r, now)
      || reviewEvidence(r, advice, now)?.verificationId !== b.verificationId) continue;
    const option = menu.actions.find(o => o.taskId === task.id && o.diff && o.projectId === task.projectId
      && o.attemptId === task.attempt?.id && o.issueId === task.issueId);
    const diff = option && exactDiff(s, option);
    const row = cases.find(c => c.id === b.id);
    if (!row || !diff || !exactArtifact(row, diff)) continue;
    try {
      const [{ articles }, { samples }] = await Promise.all([
        import('../../../src/v2/runtime-status/brief-articles.ts'), import('../../../src/v2/runtime-status/review-samples.ts'),
      ]);
      const article = structuredClone(articles[b.id]);
      if (article.image.id !== b.id || article.image.kind !== 'sample-png-pair'
        || await hash(encode(JSON.stringify(article))) !== b.contentHash
        || 'sha256:' + await hash(encode(diff.body)) !== diff.digest) continue;
      const pair = samples[b.id];
      const before = await checkedImage(pair.before.png, article.image.before);
      const after = await checkedImage(pair.after.png, article.image.after);
      if (before && after) allowed.set(r.taskId, { article, before, after, contentHash: b.contentHash });
    } catch { /* No text, advice or image if locally packaged evidence could not be checked. */ }
  }
  return allowed;
}
