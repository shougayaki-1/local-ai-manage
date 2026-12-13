import { isDeepStrictEqual as equal } from 'node:util';
import { authorDraft, confirmDraft, type StoredBrief, type Subject } from '../runtime-status/synthetic-brief.ts';
import { matchingRecord } from '../runtime-status/synthetic-review.ts';
import { candidate, confirmation, narrativeView, planFor, resultId } from './contract.ts';
import type { Saved, Source } from './ports.ts';

/**
 * Synchronous, catalog-only Agent pair for the disposable operation harness.
 * Run INSIDE FixtureLedger.review's writer; exceptions roll the whole review
 * back. Only the existing closed GUI format can leave this bridge. Its three
 * fixture Tasks are generation 1; it cannot issue proofs for other targets.
 */
export function canaryBrief(subject: Subject, generation: number, now: number): StoredBrief {
  const { repositoryId, spec, seal, artifact, verification } = subject;
  const code = matchingRecord(spec, seal, verification, subject.independent);
  const author = authorDraft(subject);
  if (!artifact || !code || !author || generation !== 1) throw Error('review_required');
  const result = { repositoryId, generation, spec, seal, artifact, verification };
  const { image, flow, before, after, checked, finding, ...copy } = author.article;
  const source: Source = {
    result,
    evidence: { forResult: resultId(result), reviewer: code.source, verdict: code.verdict,
      observedAt: 0, validUntil: code.validUntil, purpose: copy.reason, before, after, checked, finding,
      material: { kind: 'pair', before: image.before, after: image.after } },
    roles: { revision: 1, author: author.author, editor: 'synthetic-explanation-reviewer-v1' },
  };
  const plan = planFor(source, now);
  const draft = candidate(plan, source.roles.author, { target: plan.target, references: plan.references, copy });

  // The frozen, independent article hashes cover all text, exact diff, PNG
  // bytes and optional flow; approval of the code is not this check.
  const editor = confirmDraft(subject, author);
  if (!editor || !equal(author.article, {
    ...draft.copy, before: plan.before, after: plan.after, checked: plan.checked, finding: plan.finding,
    image, ...(flow && { flow }),
  })) throw Error('review_required');
  const answer = { target: plan.target, contentHash: draft.contentHash, verdict: editor.verdict };
  const saved: Saved = { draft, confirmation: confirmation(editor.by, draft, answer) };
  const view = narrativeView({ source, now, saved, witness: { editor: editor.by, ...answer } });
  if (view.status !== 'verified') throw Error('review_required');
  return { draft: author, confirmation: editor };
}
