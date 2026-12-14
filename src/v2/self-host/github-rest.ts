import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { isTimestamp } from '../authority.ts';
import { checkRepository, copyData, fields, token } from '../project-registry/policy.ts';
import type { GitHubPublication, Inspection, PublicationJob, Publisher, RemotePull, Target } from '../publication/ports.ts';
import { publishDraft } from '../publication/publish.ts';
import { check, checkTarget, inspect, publishKey, refs } from '../publication/remote.ts';
import { record, sha, verifyGlossaryTree } from './github-tree.ts';
import { glossaryBaseBranch as baseRef, glossaryRepository as name } from './scope.ts';

const api = 'https://api.github.com';
const owner = name.split('/')[0]!;
const repo = '/repos/' + name;
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
function id(n: unknown) { check(positive(n)); return String(n); }
const digest = (v: unknown) => typeof v === 'string' && /^sha256:[a-f0-9]{64}$/.test(v);

export type GitHubScope = Readonly<{
  repositoryId: string; ownerId: string; issueNumber: number; issueExternalId: string;
  issueDigest: string; publisherId: string; authGeneration: number; baseSha: string;
}>;
type Grant = Readonly<{
  scope: GitHubScope; decision: 'human-approved'; actorId: string; decidedAt: number; expiresAt: number;
}>;
type Services = Omit<Publisher, 'github'>;
export type GitHubDraft = Grant & Readonly<{
  operation: 'draft-only'; job: PublicationJob; generation: number;
  policyRevision: number; checkpointId: string; evidenceRef: string;
  headSha: string; contentDigest: string; artifactDigest: string;
  /** Server-side exclusion across inspection, dispatch and result. Not a cached GET/ETag. */
  fenceId: string;
}>;
export type GitHubGrant = Grant & Readonly<{ operation: 'issue-only' }> | GitHubDraft;

/** Trusted controller only. No default transport or authority. Credential owner
 * pins the authenticated principal + generation and honors redirect:error,
 * deadline and no-retry for every operation. No token is returned to us. */
export interface GitHubPort {
  now(): number;
  current(): GitHubGrant | null;
  get(request: Request, scope: GitHubScope): Promise<Response>;
  /** Must synchronously dispatch exactly once only under the SAME independently
   * enforced exclusive fence covering both immutable refs, absent PR (marker
   * OR head), credential and approval. Reject if the fence cannot be proved.
   * A plain fetch wrapper / GET followed by POST does NOT meet this contract. */
  guardedCreate?(request: Request, expected: Readonly<{
    scope: GitHubScope; target: Target; fenceId: string; expiresAt: number; creatingRequestId: string;
  }>): Promise<Response>;
}

/** The approved local plan fixes this digest independently of GitHub.
 * Issue text is neither returned as instructions nor sent to the Agent. */
export function issueDigest(title: string, body: string | null) {
  check(typeof title === 'string' && title.trim() && (typeof body === 'string' || body === null));
  return 'sha256:' + createHash('sha256').update(JSON.stringify(['glossary-issue/v1', title, body])).digest('hex');
}

function checkScope(s: GitHubScope) {
  fields(s, 'repositoryId ownerId issueNumber issueExternalId issueDigest publisherId authGeneration baseSha');
  checkRepository({ host: 'github.com', fullName: name, repositoryId: s.repositoryId });
  for (const v of [s.ownerId, s.repositoryId, s.issueExternalId, s.publisherId]) {
    check(typeof v === 'string' && id(Number(v)) === v);
  }
  check(positive(s.issueNumber) && positive(s.authGeneration) && digest(s.issueDigest));
  sha(s.baseSha);
}

function draft(target: Target) {
  return { title: 'v2 実行状態の用語集を追加', body: 'Refs #' + target.issueNumber + '\n\n' + target.marker,
    head: target.headRef, base: baseRef, draft: true, maintainer_can_modify: false };
}

async function json(request: Request, response: Response, status: number) {
  check(response.status === status && !response.redirected && response.url === request.url
    && /^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '') && response.body);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 4 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('github_response_size');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
}

function request(path: string, body?: object) {
  return new Request(api + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit',
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
      'User-Agent': 'local-ai-manage-glossary', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(10_000), body: body ? JSON.stringify(body) : undefined,
  });
}

function identity(value: unknown, s: GitHubScope) {
  const data = record(value);
  check(id(data.id) === s.repositoryId && data.full_name === name && data.url === api + repo
    && id(record(data.owner).id) === s.ownerId && record(data.owner).login === owner);
  return data;
}

// Never use an untrusted next URL for a fetch. Require complete, ordered
// pagination and construct each URL ourselves, including state=all.
const pulls = repo + '/pulls';
const query = '?state=all&sort=created&direction=asc&per_page=100&page=';
function pagination(link: string | null, s: GitHubScope, page: number, count: number, last?: number) {
  const links = new Map<string, number>();
  for (const part of link?.split(',') ?? []) {
    const m = /^<([^>]+)>;\s*rel="(next|last|first|prev)"$/.exec(part.trim());
    check(m && !links.has(m[2]!));
    const url = new URL(m[1]!);
    const n = Number(url.searchParams.get('page'));
    const expected = new URLSearchParams(query + n);
    expected.sort();
    url.searchParams.sort();
    check(positive(n) && n <= 10 && url.origin === api && !url.username && !url.password && !url.hash
      && [pulls, '/repositories/' + s.repositoryId + '/pulls'].includes(url.pathname)
      && url.searchParams.toString() === expected.toString());
    links.set(m[2]!, n);
  }
  const next = links.get('next'), reported = links.get('last');
  // A full page with no pagination proof is ambiguous, not evidence of
  // absence. If a last page was advertised we must reach exactly that page.
  check(count <= 100 && (!links.has('first') || (page > 1 && links.get('first') === 1))
    && (page === 1 ? !links.has('prev') : links.get('prev') === page - 1 && count > 0)
    && (!reported || (next && reported >= next && (!last || reported === last)))
    && (next ? next === page + 1 && count === 100 && (!last || next <= last)
      : last ? page === last : count < 100));
  return { next, last: last ?? reported };
}

function pull(value: unknown, target: Target, s: GitHubScope): RemotePull {
  const p = record(value), base = record(p.base), head = record(p.head);
  const expected = draft(target);
  check(positive(p.number) && p.url === api + pulls + '/' + p.number
    && p.title === expected.title && p.body === expected.body && p.state === 'open' && p.draft === true
    && p.merged_at === null && p.auto_merge === null && p.closed_at === null
    && p.maintainer_can_modify === false
    && base.ref === target.baseRef && head.ref === target.headRef
    && base.sha === target.diff.base && head.sha === target.diff.head
    && id(record(p.user).id) === target.publisherId);
  identity(base.repo, s);
  identity(head.repo, s);
  return { databaseId: id(p.id), number: p.number, repositoryId: s.repositoryId, headRepositoryId: s.repositoryId,
    authorId: target.publisherId, marker: target.marker, baseRef: base.ref, baseSha: base.sha,
    headRef: head.ref, headSha: head.sha, state: 'open', draft: true };
}

class Rest {
  readonly grant: GitHubGrant;
  readonly port: GitHubPort;
  readonly scope: GitHubScope;
  private last = 0;
  constructor(scope: GitHubScope, port: GitHubPort) {
    const grant = copyData(port.current());
    check(grant && equal(grant.scope, scope) && grant.decision === 'human-approved' && token(grant.actorId)
      && (grant.operation === 'issue-only' || grant.operation === 'draft-only'));
    fields(grant, 'scope decision actorId decidedAt expiresAt operation' + (grant.operation === 'draft-only'
      ? ' job generation policyRevision checkpointId evidenceRef headSha contentDigest artifactDigest fenceId' : ''));
    this.grant = grant;
    this.port = port;
    this.scope = scope;
    this.confirm();
  }

  confirm() {
    check(equal(this.grant, copyData(this.port.current())));
    const now = this.port.now();
    check(isTimestamp(now) && now >= this.last && isTimestamp(this.grant.decidedAt)
      && isTimestamp(this.grant.expiresAt) && this.grant.decidedAt <= now && now < this.grant.expiresAt);
    this.last = now;
  }

  async read(path: string, paged = false) {
    const req = request(path);
    this.confirm();
    const res = await this.port.get(req, copyData(this.scope));
    const link = res.headers.get('link');
    check(paged || link === null);
    const value = await json(req, res, 200);
    this.confirm();
    return { value, link };
  }

  async get(path: string) { return (await this.read(repo + path)).value; }

  async ref(branch: string, expected: string) {
    const result = await this.get('/git/matching-refs/heads/' + branch);
    check(Array.isArray(result) && result.length <= 1);
    if (result.length === 0) return false;
    const r = record(result[0]), obj = record(r.object);
    check(r.ref === 'refs/heads/' + branch && obj.type === 'commit' && obj.sha === expected);
    return true;
  }

  async issue() {
    const s = this.scope;
    check(id(record((await this.read('/user')).value).id) === s.publisherId);
    const project = identity(await this.get(''), s);
    check(project.archived === false && project.disabled === false && project.fork === false
      && record(project.permissions).pull === true);
    const issue = record(await this.get('/issues/' + s.issueNumber));
    check(!Object.hasOwn(issue, 'pull_request') && issue.state === 'open' && issue.closed_at === null
      && issue.repository_url === api + repo && issue.url === api + repo + '/issues/' + s.issueNumber
      && id(issue.id) === s.issueExternalId && issue.number === s.issueNumber
      && typeof issue.title === 'string' && (typeof issue.body === 'string' || issue.body === null)
      && issueDigest(issue.title, issue.body) === s.issueDigest);
    check(await this.ref(baseRef, s.baseSha));
    this.confirm();
    return copyData(s);
  }

  async candidates(target: Target) {
    const matches: RemotePull[] = [];
    const ids = new Set<string>();
    let previous = 0;
    let last: number | undefined;
    for (let page = 1; ; page++) {
      const { value, link } = await this.read(pulls + query + page, true);
      check(Array.isArray(value));
      for (const raw of value) {
        const row = record(raw), ref = record(row.head).ref;
        identity(record(row.base).repo, this.scope);
        check(positive(row.number) && row.number > previous && !ids.has(id(row.id))
          && typeof ref === 'string' && ref && (typeof row.body === 'string' || row.body === null));
        ids.add(id(row.id));
        previous = row.number;
        if (ref === target.headRef || row.body?.includes(target.marker)) {
          check(!matches.length);
          matches.push(pull(row, target, this.scope));
        }
      }
      const pages = pagination(link, this.scope, page, value.length, last);
      last = pages.last;
      if (!pages.next) break;
    }
    if (matches[0]) {
      const detail = record(await this.get('/pulls/' + matches[0].number));
      check(detail.merged === false && equal(matches[0], pull(detail, target, this.scope)));
    }
    return matches;
  }
}

/** The only mutation route goes through #35's admission, evidence checks,
 * approval and durable outbox. Never expose bare createDraft to the GUI. */
export class GlossaryGitHub {
  readonly #scope: GitHubScope;
  readonly #port: GitHubPort;
  constructor(scope: GitHubScope, port: GitHubPort) {
    this.#scope = copyData(scope);
    checkScope(this.#scope);
    this.#port = port;
  }

  async readIssue() {
    try {
      const rest = new Rest(this.#scope, this.#port);
      check(rest.grant.operation === 'issue-only');
      return await rest.issue();
    }
    catch { throw new Error('github_issue_unverified'); }
  }

  async publish(deps: Services, job: PublicationJob) {
    // REST transport errors and arbitrary remote content never cross this boundary.
    let manual = false;
    try {
      const rest = new Rest(this.#scope, this.#port);
      const s = rest.scope, g = rest.grant;
      check(g.operation === 'draft-only' && token(g.fenceId) && typeof this.#port.guardedCreate === 'function'
        && equal(g.job, job) && g.job.repositoryId === s.repositoryId
        && g.generation === 1 && positive(g.policyRevision) && digest(g.contentDigest) && digest(g.artifactDigest));
      fields(g.job, 'repositoryId taskId attemptId');
      const { repositoryId, issueNumber, issueExternalId, publisherId } = s;
      const key = publishKey(repositoryId, issueExternalId, g.generation);
      const diff = { base: s.baseSha, head: sha(g.headSha), digest: g.artifactDigest };
      const target = { repositoryId, issueNumber, issueExternalId, publisherId, baseRef, ...refs(key), diff };
      checkTarget(target, key);
      let prepared = false;
      const github: GitHubPublication = {
        inspect: async input => {
          prepared = false;
          check(equal(input, target));
          await rest.issue();
          const pushed = await rest.ref(target.headRef, diff.head);
          if (pushed) await verifyGlossaryTree(path => rest.get(path), diff, g.contentDigest);
          const candidates = await rest.candidates(target);
          check(await rest.ref(baseRef, diff.base) && await rest.ref(target.headRef, diff.head) === pushed);
          rest.confirm();
          const view: Inspection = { kind: 'complete', repositoryId, issueNumber, issueExternalId,
            baseRef, baseSha: diff.base, headRef: target.headRef, head: pushed ? diff : null, pulls: candidates };
          const observed = inspect(target, view);
          prepared = observed.pushed && !observed.pull;
          return view;
        },
        pushNewHead: async () => {
          // Deliberately stop after the durable pushing marker. Only a separately
          // authorized actor may stage this exact ref; our adapter cannot write it.
          manual = true;
          throw new Error('github_manual_ref_required');
        },
        createDraft: async (input, expectedHead) => {
          check(prepared && equal(input, target) && expectedHead === diff.head);
          prepared = false;
          const entry = deps.outbox.read(g.job.taskId);
          check(entry?.phase === 'creating' && equal(entry.intent.target, target)
            && equal(entry.intent.job, g.job) && entry.intent.key === key
            && entry.intent.checkpointId === g.checkpointId && entry.intent.evidenceRef === g.evidenceRef);
          const req = request(pulls, draft(target));
          const expected = copyData({ scope: s, target, fenceId: g.fenceId, expiresAt: g.expiresAt,
            creatingRequestId: entry.audit.requestId });
          rest.confirm();
          // No await between committing "creating", rechecking and dispatch.
          const response = await this.#port.guardedCreate!(req, expected);
          pull(await json(req, response, 201), target, s);
          // publishDraft will re-read every page, detail and both refs to confirm.
          rest.confirm();
        },
      };
      const current: Publisher['current'] = (spec, checkpoint) => {
        const p = deps.current(spec, checkpoint);
        rest.confirm();
        check(checkpoint.status === 'sealed' && spec.attemptId === g.job.attemptId
          && spec.scope.taskId === g.job.taskId && spec.scope.policyRevision === g.policyRevision
          && equal(checkpoint.diff, diff) && checkpoint.artifactDigest === g.artifactDigest
          && checkpoint.id === g.checkpointId && p.currentPolicyRevision === g.policyRevision
          && p.verification.evidenceRef === g.evidenceRef && p.activeGeneration === g.generation
          && p.issueNumber === issueNumber && p.issueExternalId === issueExternalId
          && p.publisherId === publisherId && p.repositoryId === repositoryId && p.baseRef === baseRef);
        const permission = {category: 'permission' as const, operation: 'publish' as const, diff};
        check(p.requiredApprovals.some(target => equal(target, permission))
          && p.approvals.some(approval => approval.status === 'granted' && approval.source === 'local'
            && approval.actorId === g.actorId && approval.decidedAt === g.decidedAt
            && approval.expiresAt === g.expiresAt && equal(approval.scope, spec.scope)
            && equal(approval.target, permission)));
        return p;
      };
      const result = await publishDraft({ ...deps, github, current }, g.job);
      check(equal(result.intent.target, target) && result.intent.evidenceRef === g.evidenceRef
        && result.intent.checkpointId === g.checkpointId && result.intent.scope.policyRevision === g.policyRevision);
      return result;
    } catch {
      throw new Error(manual ? 'github_manual_ref_required' : 'github_publication_unverified');
    }
  }
}
