// An isolated test/demo lane. This file is outside the shipped server build.
// No real SIWC client, App Server, network, auth, executable, or repository I/O.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { PilotLedger } from '../../src/v2/self-host/request-ledger.ts';
import { glossaryBaseBranch, glossaryLimit, glossaryPath, glossaryRepository } from '../../src/v2/self-host/scope.ts';

const hash = (data: string | Uint8Array) => 'sha256:' + createHash('sha256').update(data).digest('hex');
const headings = Object.freeze(['待機', '認証失効', '予約', '実行', '独立終了', '照合待ち', '検証', '承認']);
const title = '# Local AI Manage v2 用語集';
const prompt = [
  'これは正式な実行指示ではなく、#61 の合成試験です。外部操作は一切行いません。',
  '観測、予約、起動、照合、検証、人による判断は別々の状態です。観測や候補だけで承認しません。',
  '次の8項目それぞれに、状態の意味と利用者の次の操作を一段落で書いてください。',
  headings.join('、'),
  '1つの日本語Markdown文字列だけを返し、トップ見出しは「Local AI Manage v2 用語集」とします。',
].join('\n');
export const siwcSimulationBinding = Object.freeze({
  lane: 'test-only',
  issue: 61,
  issueId: '6993028933',
  issueDigest: 'sha256:5ed58d3996054808d3ee5f9159481da43f2b8adbe93cc29e0af3db3a1e15d7c4',
  repository: glossaryRepository,
  repositoryId: '1403128627',
  ref: glossaryBaseBranch,
  head: '554ed33058dd7a96898e77c086988cbf362c513e',
  tree: 'b0a1e86ef90a00bc4024815de90adfb6b06dfc3f',
  route: 'synthetic-openai-siwc',
  provider: 'openai-test-fixture',
  account: 'synthetic-account-61',
  workspace: 'synthetic-workspace-61',
  app: 'synthetic-app-61',
  model: 'synthetic-model-61',
  effort: 'low',
  target: glossaryPath,
  result: 'inert-markdown-candidate-only',
  maxBytes: glossaryLimit,
  promptDigest: hash(prompt),
});
const bindingDigest = hash(JSON.stringify(siwcSimulationBinding));
const ledgerPlan = 'siwc-simulation:' + bindingDigest;
const ttl = 5_000;
const deadline = 700;

export const fakeCandidateMarkdown = title + '\n\n' + [
  '次の条件が揃うまで開始しません。表示された待機理由を確認します。',
  '指定した認証が使えません。本人が正式な手順で確認します。',
  '実行前に必要な枠を確保した状態です。まだ処理を開始したとは扱いません。',
  '処理を開始した状態です。進捗を見て、重ねて開始しません。',
  '実行担当とは別に終了を確認した状態です。結果と終了証跡を照合します。',
  '処理の結果が確定していません。再試行せず、既存の証跡を調べます。',
  '成果候補と検証結果を確認する段階です。差分と未検証事項を読みます。',
  '人が対象と証跡を照合して判断します。AIの提案だけでは承認しません。',
].map((body, i) => '## ' + headings[i] + '\n' + body + '\n').join('\n');

export function fakeSiwcSnapshot(now = Date.now()) {
  const issue = (source: string) => ({ source, bindingDigest, observedAt: now, validUntil: now + ttl });
  return {
    evidenceClass: 'synthetic-only',
    binding: structuredClone(siwcSimulationBinding),
    accountAndModel: {
      ...issue('synthetic-account-observer'), revision: 'fixture-account-1',
      account: siwcSimulationBinding.account, workspace: siwcSimulationBinding.workspace,
      app: siwcSimulationBinding.app, model: siwcSimulationBinding.model,
      effort: siwcSimulationBinding.effort, available: true,
    },
    appCap: {
      ...issue('synthetic-app-owner'), revision: 'fixture-app-1',
      account: siwcSimulationBinding.account, app: siwcSimulationBinding.app,
      percent: 25,
    },
    creditDeny: {
      ...issue('synthetic-credit-authority'), revision: 'fixture-credit-1',
      deny: true, separatelyApproved: true,
    },
    planConsent: {
      ...issue('synthetic-plan-owner'), revision: 'fixture-plan-1',
      planUseConsented: true, currentIncludedUseAllowed: true, notRateLimited: true,
    },
    approval: {
      ...issue('synthetic-operator'), revision: 'fixture-operator-1',
      authority: 'synthetic-controller-approval', approve: 'candidate-preview-only',
    },
  };
}

type Dict = Record<string, unknown>;
type Kind = 'success' | '429' | '503' | 'partial' | 'lost' | 'silence' | 'reject';
type Peer = Readonly<Record<never, never>>;
const peers = new WeakMap<Peer, { samples: unknown[]; configuredReply: Readonly<Record<string, unknown>>; read: number; calls: number }>();
export function createFakeSiwcPeer(options: { observations?: readonly unknown[]; reply?: Kind | Readonly<Record<string, unknown>> } = {}): Peer {
  // Data only and no callback, service URL, socket or client injection.
  const reply = options.reply ?? 'success';
  const configuredReply = typeof reply === 'string' ? { kind: reply } : structuredClone(reply);
  const peer = Object.freeze({});
  peers.set(peer, { samples: structuredClone([...(options.observations ?? Array(3).fill(fakeSiwcSnapshot()))]),
    configuredReply, read: 0, calls: 0 });
  return peer;
}
export function fakeSiwcCalls(peer: Peer): number {
  return peers.get(peer)?.calls ?? 0;
}

function record(value: unknown, names: string): value is Dict {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === names.split(' ').length
    && names.split(' ').every(k => Object.hasOwn(value, k));
}

function stamp(fact: unknown, now: number, source: string, fieldNames: string): fact is Dict {
  if (!record(fact, 'source bindingDigest observedAt validUntil revision ' + fieldNames)
    || fact.source !== source || fact.bindingDigest !== bindingDigest
    || typeof fact.observedAt !== 'number' || typeof fact.validUntil !== 'number'
    || !Number.isSafeInteger(fact.observedAt) || !Number.isSafeInteger(fact.validUntil)
    || !Number.isSafeInteger(now) || fact.observedAt > now || now >= fact.validUntil
    || fact.validUntil - fact.observedAt > ttl || fact.observedAt <= 0) return false;
  return typeof fact.revision === 'string' && /^fixture-[a-z0-9-]{1,40}$/.test(fact.revision);
}

// All accepted inputs are simulated and bound to the same pinned Issue and
// route, including cap, consent and approval. A cap is not a reserve API.
function observe(peer: Peer) {
  const sim = peers.get(peer);
  const x = sim && sim.samples[sim.read++];
  const now = Date.now();
  if (!record(x, 'evidenceClass binding accountAndModel appCap creditDeny planConsent approval')
    || x.evidenceClass !== 'synthetic-only' || !isDeepStrictEqual(x.binding, siwcSimulationBinding)) return null;
  const { accountAndModel: a, appCap: c, creditDeny: d, planConsent: p, approval: q } = x;
  const b = siwcSimulationBinding;
  if (!stamp(a, now, 'synthetic-account-observer', 'account workspace app model effort available')
    || a.account !== b.account || a.workspace !== b.workspace || a.app !== b.app || a.model !== b.model
    || a.effort !== b.effort || a.available !== true
    || !stamp(c, now, 'synthetic-app-owner', 'account app percent') || c.account !== b.account || c.app !== b.app
    || typeof c.percent !== 'number' || !Number.isInteger(c.percent) || c.percent < 1 || c.percent >= 100
    || !stamp(d, now, 'synthetic-credit-authority', 'deny separatelyApproved')
    || d.deny !== true || d.separatelyApproved !== true
    || !stamp(p, now, 'synthetic-plan-owner', 'planUseConsented currentIncludedUseAllowed notRateLimited')
    || p.planUseConsented !== true || p.currentIncludedUseAllowed !== true || p.notRateLimited !== true
    || !stamp(q, now, 'synthetic-operator', 'authority approve')
    || q.authority !== 'synthetic-controller-approval' || q.approve !== 'candidate-preview-only') return null;
  const facts = [a, c, d, p, q];
  return {
    // Compare revisions and cap across all observations. Renewal can extend
    // freshness only if the observed settings did not change in between.
    policy: JSON.stringify([...facts.map(f => f.revision), c.percent]),
    observations: facts.map(f => Number(f.observedAt)),
    expiresAt: Math.min(...facts.map(f => Number(f.validUntil))),
    time: now,
  };
}

type Evidence = NonNullable<ReturnType<typeof observe>>;
function current(prior: Evidence, next: Evidence | null): next is Evidence {
  const now = Date.now();
  return Boolean(next && next.policy === prior.policy && next.time >= prior.time
    && now >= next.time && now < next.expiresAt && next.time < prior.expiresAt
    && next.observations.every((t, i) => t >= prior.observations[i]!));
}

async function response(peer: Peer, token: string) {
  const simulated = peers.get(peer);
  if (!simulated) return null;
  simulated.calls++;
  const chosen = simulated.configuredReply;
  switch (chosen.kind) {
    case '429': case '503': case 'partial': case 'lost': return null;
    case 'reject': throw Error('synthetic_transport');
    case 'silence': return new Promise<never>(() => {});
    case 'success': {
      // Missing properties use the built-in good response. Explicit malformed
      // (e.g. null/undefined) and contradictory values never use the defaults.
      const defaults = { terminal: true, request: token, bindingDigest,
        target: glossaryPath, content: Buffer.from(fakeCandidateMarkdown) };
      return {
        terminal: Object.hasOwn(chosen, 'terminal') ? chosen.terminal : defaults.terminal,
        request: Object.hasOwn(chosen, 'request') ? chosen.request : defaults.request,
        bindingDigest: Object.hasOwn(chosen, 'bindingDigest') ? chosen.bindingDigest : defaults.bindingDigest,
        target: Object.hasOwn(chosen, 'target') ? chosen.target : defaults.target,
        content: Object.hasOwn(chosen, 'content') ? chosen.content : defaults.content,
      };
    }
    default: return null;
  }
}

function preview(value: Awaited<ReturnType<typeof response>>, request: string) {
  if (!value || value.terminal !== true || value.request !== request
    || value.bindingDigest !== bindingDigest || value.target !== glossaryPath
    || !(value.content instanceof Uint8Array) || value.content.length === 0 || value.content.length > glossaryLimit) return null;
  const bytes = Uint8Array.from(value.content);
  let markdown: string;
  try { markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return null; }
  if (!markdown.startsWith(title + '\n\n') || !markdown.endsWith('\n')
    || /[\p{C}\u2028\u2029<>\[\]\\`]/u.test(markdown.replaceAll('\n', ''))) return null;
  const parts = markdown.slice(title.length + 2).split(/^## /mu);
  if (parts.shift() !== '' || parts.length !== headings.length || parts.some((value, i) => {
    const heading = headings[i] + '\n';
    const [body, ...rest] = value.slice(heading.length).split('\n');
    return !value.startsWith(heading) || !body?.trim() || rest.some(Boolean)
      || /^\s*(?:[*_#~+>-]|[0-9]+[.)])/u.test(body) || /(?:https?:|mailto:|www\.)/iu.test(body);
  })) return null;
  return Object.freeze({ status: 'synthetic-preview-only' as const, target: glossaryPath, digest: hash(bytes), markdown });
}

export type SimulationOutcome = Readonly<{
  status: 'denied' | 'held' | 'already-consumed';
}> | Readonly<{ status: 'preview'; candidate: NonNullable<ReturnType<typeof preview>> }>;

// A synthetic run never accepts a caller-supplied DB root or run identifier.
const temporaryBase = (() => {
  const path = realpathSync('/tmp');
  const info = lstatSync(path);
  return info.isDirectory() && (info.uid === 0 && (info.mode & 0o1000) !== 0
    || info.uid === process.getuid?.() && (info.mode & 0o022) === 0) ? path : undefined;
})();
function scope(directory: string) {
  const path = join(directory, 'intent.sqlite');
  if (!temporaryBase || dirname(directory) !== temporaryBase || !/^lam61-fake-siwc-[a-zA-Z0-9]{6}$/.test(basename(directory))
    || realpathSync(directory) !== directory) throw Error('synthetic_directory');
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700) {
    throw Error('synthetic_directory');
  }
  return { path, generation: 'siwc-demo-only:' + basename(directory) };
}

export function inspectSiwcSimulation(directory: string) {
  const { path, generation } = scope(directory);
  const ledger = new PilotLedger(path, ledgerPlan, generation, 'inspect');
  try {
    const x = ledger.view();
    // An interrupted submitted request remains consumed but undetermined.
    // Durable dispatched means a terminal fake preview was seen, not retained.
    return Object.freeze({ consumed: x.phase !== 'empty',
      state: x.phase === 'submitted' || x.phase === 'held' ? 'held'
        : x.phase === 'dispatched' ? 'preview-not-retained' : 'unclaimed' });
  } finally { ledger.close(); }
}

export function createSiwcSimulation() {
  if (!temporaryBase || !process.getuid?.()) throw Error('synthetic_directory');
  const directory = mkdtempSync(join(temporaryBase, 'lam61-fake-siwc-'));
  const { path, generation } = scope(directory);
  const ledger = new PilotLedger(path, ledgerPlan, generation, 'create');
  return Object.freeze({
    directory,
    async attempt(peer: Peer): Promise<SimulationOutcome> {
      if (ledger.view().phase !== 'empty') return { status: 'already-consumed' };
      const first = observe(peer);
      if (!first) return { status: 'denied' };
      const token = randomUUID();
      try {
        ledger.claim(token, () => {
          const now = Date.now();
          if (!(now >= first.time && now < first.expiresAt)) throw Error('stale_synthetic_observation');
        });
      } catch {
        // If the database cannot show the definitive no-claim state, report
        // hold rather than silently permitting another provider request.
        try { if (ledger.view().phase === 'empty') return { status: 'denied' }; }
        catch { /* No trustworthy local state. */ }
        return { status: 'held' };
      }
      let candidate: ReturnType<typeof preview> = null;
      const controller = new AbortController();
      try {
        const beforeDispatch = observe(peer);
        if (current(first, beforeDispatch)) {
          const message = await Promise.race([
            response(peer, token), delay(deadline, null, { signal: controller.signal }),
          ]);
          const afterResponse = observe(peer);
          if (current(beforeDispatch, afterResponse)) {
            candidate = preview(message, token);
            if (!current(beforeDispatch, afterResponse)) candidate = null;
          }
        }
      } catch {
        // Uncertainty after claim never releases capacity or retries the peer.
      } finally { controller.abort(); }
      try { ledger.finish(token, candidate ? 'dispatched' : 'held'); }
      catch { return { status: 'held' }; }
      return candidate ? { status: 'preview', candidate } : { status: 'held' };
    },
    close() { ledger.close(); },
  });
}
