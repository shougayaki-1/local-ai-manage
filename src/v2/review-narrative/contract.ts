import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp, sameDiff, sameScope, sameWorktree } from '../authority.ts';
import { parseId } from '../model.ts';
import type {
  Author, Candidate, Confirmation, Copy, Editor, NarrativeStore, Plan, Proposal, Result, Saved, Snapshot, Source, View,
} from './ports.ts';

function requireFact(value: unknown): asserts value {
  if (!value) throw new Error('invalid_narrative');
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const hex = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const principal = (s: string) => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/.test(s);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
// Plain bounded local copy. Never render as HTML/Markdown or use as a path.
// Semantic accuracy still requires independent, current review.
function text(s: string) {
  return typeof s === 'string' && s.trim().length > 0 && s.length <= 320
    && /^[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}a-zA-Z0-9 、。「」『』【】ー々（）！？・％〜…－＋-]+$/u.test(s);
}

/** Includes launch scope/policy, route, worktree, attempt and sealed UTF-8
 * artifact, not just the two Git endpoint names. A digest is not authority. */
export function resultId(result: Result) {
  const { repositoryId, generation, spec, seal, artifact, verification } = result;
  return digest(['result/v1', repositoryId, generation, spec, seal, artifact, verification]);
}

export function planFor(source: Source, now: number): Plan {
  const { result, evidence: e, roles } = source;
  const { repositoryId, generation, spec, seal, artifact: a, verification: v } = result;
  const { projectId, issueId, taskId, policyRevision } = spec.scope;
  for (const id of [projectId, issueId, taskId, spec.attemptId, spec.reservationId, seal.id]) parseId(id);
  requireFact(typeof repositoryId === 'string' && /^[1-9][0-9]{0,19}$/.test(repositoryId)
    && positive(generation) && positive(policyRevision) && positive(roles.revision)
    && spec.version === 1 && (spec.stage === 'implement' || spec.stage === 'repair')
    && seal.status === 'sealed' && positive(seal.revision) && spec.attemptId === seal.attemptId
    && sameScope(spec.scope, seal.scope) && sameScope(seal.scope, v.scope)
    && sameWorktree(spec.worktree, seal.worktree) && seal.id === a.checkpointId && seal.id === v.checkpointId
    && spec.diff.base === a.base && sameDiff(seal.diff, a) && sameDiff(v.diff, a)
    && typeof a.base === 'string' && typeof a.head === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(a.base)
    && a.base.length === a.head.length && /^[0-9a-f]+$/.test(a.head) && a.base !== a.head
    && typeof a.body === 'string' && a.body.length > 0 && Buffer.byteLength(a.body) <= 1_048_576
    && Buffer.from(a.body).toString() === a.body && a.digest === 'sha256:' + hash(a.body)
    && seal.artifactDigest === a.digest && typeof v.evidenceRef === 'string'
    && v.evidenceRef.trim().length > 0 && v.evidenceRef.length <= 1024
    && ['passed', 'failed', 'blocked'].includes(v.verdict) && ['accepted', 'rejected'].includes(e.verdict)
    && isTimestamp(now) && isTimestamp(e.observedAt) && isTimestamp(e.validUntil) && isTimestamp(spec.expiresAt)
    && e.observedAt <= now && now < e.validUntil && e.validUntil <= spec.expiresAt
    && e.forResult === resultId(result));
  const identities = [roles.author, roles.editor, e.reviewer];
  requireFact(identities.every(principal) && new Set(identities).size === identities.length);
  const { purpose, before, after, checked, finding, material } = e;
  requireFact([purpose, before, after, checked, finding].every(text));
  if (material !== null) {
    requireFact(hex(material.before) && hex(material.after)
      && equal(material, { kind: 'pair', before: material.before, after: material.after }));
  }
  return {
    target: digest(['explanation/v1', e, roles]),
    references: { artifact: a.digest, verification: digest(v), review: digest(e),
      material: material === null ? null : digest(material) },
    purpose, before, after, checked, finding, verification: v.verdict, review: e.verdict, validUntil: e.validUntil,
  };
}

// Accept only author fields. The server retains the exact check result,
// code-review outcome, before/after, references and approved material digests.
export function candidate(plan: Plan, author: string, input: unknown): Candidate {
  const proposal = structuredClone(input) as Proposal;
  requireFact(proposal?.copy);
  const { subject, reason, effect, risk, outstanding, decision, suggestion, rationale } = proposal.copy;
  requireFact([subject, reason, effect, risk, outstanding, decision, rationale].every(text)
    && (suggestion === 'hold' || suggestion === 'revise'
      || suggestion === 'approve' && plan.verification === 'passed' && plan.review === 'accepted'));
  const copy: Copy = { subject, reason, effect, risk, outstanding, decision, suggestion, rationale };
  const expected = { target: plan.target, references: plan.references, copy };
  requireFact(equal(proposal, expected));
  return { author, ...expected, contentHash: digest(['copy/v1', author, expected]) };
}

export function confirmation(editor: string, draft: Candidate, input: unknown): Confirmation {
  const { target, contentHash } = draft;
  const answer = { target, contentHash, verdict: 'consistent' as const };
  requireFact(equal(structuredClone(input), answer));
  return { editor, ...answer };
}

export function narrativeView(snapshot: Snapshot): View {
  const { source, saved, now, witness } = snapshot;
  if (!saved) return { status: 'not_generated' };
  if (!source) return { status: 'stale' };
  try {
    const plan = planFor(source, now);
    const draft = candidate(plan, source.roles.author, {
      target: saved.draft.target, references: saved.draft.references, copy: saved.draft.copy,
    });
    if (!equal(saved.draft, draft)) return { status: 'stale' };
    if (!witness || !saved.confirmation) return { status: 'unverified' };
    const exact = { editor: source.roles.editor, target: plan.target, contentHash: draft.contentHash, verdict: 'consistent' };
    if (equal(witness, exact) && equal(saved, { draft, confirmation: exact })) {
      return { status: 'verified', plan, copy: draft.copy, contentHash: draft.contentHash };
    }
  } catch { /* No fallback to unchecked copy on malformed or stale evidence. */ }
  return { status: 'stale' };
}

function current(s: Snapshot, author: Author, editor: Editor) {
  requireFact(s.source && s.source.roles.author === author.identity && s.source.roles.editor === editor.identity);
  return planFor(s.source, s.now);
}

/** No default provider. No human permission, launch, approval or publication port. */
export async function explain(store: NarrativeStore, author: Author, editor: Editor): Promise<View> {
  const first = store.read();
  const plan = current(first, author, editor);
  const existing = narrativeView(first);
  if (existing.status === 'verified') return existing; // e.g. lost COMMIT reply
  const authorId = author.identity;
  const editorId = editor.identity;
  function check(s: Snapshot) {
    requireFact(s.now >= first.now && authorId === author.identity && editorId === editor.identity
      && equal(current(s, author, editor), plan));
  }
  const draft = candidate(plan, authorId, await author.generate(structuredClone(plan)));
  const next = store.read();
  check(next);
  requireFact(equal(next.saved, first.saved));
  const answer = await editor.check(structuredClone(plan), structuredClone(draft));
  const saved: Saved = { draft, confirmation: confirmation(editorId, draft, answer) };
  store.write(locked => {
    check(locked);
    requireFact(locked.now >= next.now && equal(locked.saved, first.saved)
      && narrativeView({ ...locked, saved }).status === 'verified');
    return structuredClone(saved);
  });
  // Never return uncommitted output, even if the port lost its result.
  const committed = store.read();
  check(committed);
  requireFact(equal(committed.saved, saved));
  const view = narrativeView(committed);
  requireFact(view.status === 'verified');
  return view;
}
