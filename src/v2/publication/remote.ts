import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { sameDiff } from '../authority.ts';
import type { Inspection, PullId, Target } from './ports.ts';

export function check(value: unknown, reason = 'publication_binding'): asserts value {
  if (!value) throw new Error(reason);
}

const externalId = (id: string) => typeof id === 'string' && /^[1-9][0-9]{0,19}$/.test(id);
const positive = (id: number) => Number.isSafeInteger(id) && id > 0;
const oid = (hash: string) => typeof hash === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)
  && !/^0+$/.test(hash);

export function publishKey(repositoryId: string, issueExternalId: string, generation: number) {
  check(externalId(repositoryId) && externalId(issueExternalId) && positive(generation));
  const tuple = ['github.com', 'v2:publish', repositoryId, issueExternalId, generation];
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

export function refs(key: string) {
  return { headRef: 'v2/publish/' + key, marker: '<!-- local-ai-manage:v2:publish:' + key + ' -->' };
}

export function checkTarget(target: Target, key: string) {
  const { baseRef, diff } = target;
  check(positive(target.issueNumber) && externalId(target.publisherId)
    && typeof baseRef === 'string' && baseRef.length <= 240 && !baseRef.startsWith('refs/')
    && !baseRef.startsWith('v2/publish/') && !baseRef.includes('..')
    && baseRef.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part)
      && !part.endsWith('.') && !part.endsWith('.lock'))
    && target.headRef === refs(key).headRef && target.marker === refs(key).marker
    && oid(diff.base) && oid(diff.head) && diff.head !== diff.base && diff.head.length === diff.base.length
    && typeof diff.digest === 'string' && /^(?:sha256:)?[a-f0-9]{64}$/.test(diff.digest));
}

export function checkedPull(value: PullId): PullId {
  check(externalId(value.databaseId) && positive(value.number), 'remote_pr');
  return { databaseId: value.databaseId, number: value.number };
}

/** A missing head is meaningful only on an authoritative complete lookup of this exact target. */
export function inspect(target: Target, view: Inspection) {
  const { repositoryId, issueExternalId, issueNumber, baseRef, headRef, marker, diff, publisherId } = target;
  check(view?.kind === 'complete' && view.repositoryId === repositoryId && view.issueExternalId === issueExternalId
    && view.issueNumber === issueNumber && view.baseRef === baseRef && view.headRef === headRef
    && view.baseSha === diff.base && Array.isArray(view.pulls) && view.pulls.length <= 1
    && (view.head === null || view.head && sameDiff(view.head, diff)), 'remote_reconciliation');
  if (!view.pulls.length) return { pushed: !!view.head, pull: null };
  const pull = view.pulls[0];
  check(view.head && pull, 'remote_pr');
  const identity = checkedPull(pull);
  check(equal(pull, { ...identity, repositoryId, headRepositoryId: repositoryId, authorId: publisherId,
    marker, baseRef, baseSha: diff.base, headRef, headSha: diff.head, state: 'open', draft: true }), 'remote_pr');
  return { pushed: true, pull: identity };
}
