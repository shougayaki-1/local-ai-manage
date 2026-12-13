import { actionPath, reviewDecisions, type ActionKind, type ActionMenu, type ActionOption, type ActionReason,
  type ActionRequest, type ActionResult } from '../../../src/v2/runtime-status/actions-contract.ts';
import { canarySlot } from '../../../src/v2/runtime-status/canary-catalog.ts';
import { decodeActionMenu, decodeActionResult } from '../../../src/v2/runtime-status/decode-actions.ts';
import { maxSnapshotBytes } from '../../../src/v2/runtime-status/decode.ts';
import type { RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import type { createFeed } from './feed.ts';
import { appliedLabel, operationReason } from './operation-labels.ts';
import { binding, choiceKey, planBatch, preflight, type BatchItem, type BatchView } from './batch.ts';
import { checkedArticles, type CheckedArticle } from './review-materials.ts';
import { blocked } from './validate-operations.ts';

type Notice = { severity: 'success' | 'warning' | 'error'; message: string; subject?: string };
type Stage = 'hidden' | 'loading' | 'ready' | 'unavailable' | 'sending' | 'confirming';
export type ControlView = {
  stage: Stage;
  menu?: ActionMenu;
  articles?: ReadonlyMap<string, CheckedArticle>;
  notice?: Notice;
  batch?: BatchView;
  menuVersion: number;
};
type Monitor = Pick<ReturnType<typeof createFeed>, 'get' | 'expire' | 'refresh' | 'subscribe'>;
type Transport = (url: string, options: RequestInit) => Promise<Response>;
const transport: Transport = (url, options) => fetch(url, options);
const requestDefaults = { mode: 'same-origin', credentials: 'same-origin', cache: 'no-store', redirect: 'error' } as const;

function problem(reason: ActionReason): Notice {
  return { severity: 'warning', message: operationReason[reason] };
}
function errorCode(status: number): ActionReason {
  return ({ 400: 'invalid', 403: 'forbidden', 404: 'unsupported', 409: 'stale', 429: 'busy' } as Record<number, ActionReason>)[status] ?? 'storage_unknown';
}
async function json(response: Response): Promise<unknown> {
  if (!response.headers.get('content-type')?.startsWith('application/json')
    || Number(response.headers.get('content-length')) > maxSnapshotBytes) throw Error('invalid_response');
  const body = await response.text();
  if (body.length > maxSnapshotBytes || new TextEncoder().encode(body).length > maxSnapshotBytes) throw Error('oversize_response');
  return JSON.parse(body);
}
function fingerprint(s: RuntimeSnapshot) {
  // Expiry can invalidate choices on a new observation of the same commit.
  return JSON.stringify([s.cursor, s.reviews.map(r => [r.approval, r.disposition, r.brief, !!r.independent && r.independent.validUntil > s.observedAt]),
    ...[s.accounts, s.agents, s.quota].map(xs => xs.map(x => x.freshness))]);
}

/**
 * Exactly one in-flight operation. Only the monitor owns committed state.
 * This controller retains a session-bound menu, an ephemeral CSRF value
 * and a short notice; it cannot directly write a task or accept a diff.
 */
export function createOperations(feed: Monitor, request: Transport = transport) {
  let menuVersion = 0;
  let state: ControlView = { stage: 'hidden', menuVersion };
  let menuRead: AbortController | undefined, submission: AbortController | undefined;
  let signature: string | undefined, csrf: string | undefined;
  let receipt: { kind: ActionKind; cursor: string; subject: string; option: ActionOption } | undefined;
  let notice: Notice | undefined;
  let batch: BatchView | undefined;
  let run: { stop: boolean } | undefined;
  const listeners = new Set<() => void>();
  function show(stage: Stage, menu?: ActionMenu, articles = menu && state.menu === menu ? state.articles : undefined) {
    state = { stage, menu, articles, notice: run ? undefined : notice, batch, menuVersion };
    for (const listener of listeners) listener();
  }
  function forgetMenu() {
    menuRead?.abort();
    menuRead = undefined;
    signature = undefined;
    csrf = undefined;
  }
  function reset() {
    forgetMenu();
    submission?.abort();
    submission = undefined;
    receipt = undefined;
    notice = undefined;
    batch = undefined;
    run = undefined;
    show('hidden');
  }
  function unavailable(reason: ActionReason) {
    notice = problem(reason);
    show('unavailable');
  }
  async function load(s: RuntimeSnapshot) {
    forgetMenu();
    signature = fingerprint(s);
    const reader = new AbortController();
    menuRead = reader;
    show('loading');
    const timer = setTimeout(() => reader.abort(), 10_000);
    try {
      const response = await request(actionPath, { ...requestDefaults, signal: reader.signal, headers: { Accept: 'application/json' } });
      if (menuRead !== reader) return;
      if (response.status === 401) return feed.expire();
      if (!response.ok) return unavailable(response.status === 503 ? 'busy' : errorCode(response.status));
      const token = response.headers.get('X-Preview-CSRF');
      if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return unavailable('forbidden');
      const menu = decodeActionMenu(await json(response), s);
      if (menuRead !== reader) return;
      const articles = s.reviews.some(r => r.brief?.status === 'verified') ? await checkedArticles(s, menu) : undefined;
      if (menuRead !== reader) return;
      if (reader.signal.aborted) return unavailable('busy');
      csrf = token;
      menuVersion++; // also invalidate consent on same-cursor grant or observation changes
      show('ready', menu, articles);
    } catch {
      if (menuRead === reader) unavailable('stale');
    } finally { clearTimeout(timer); }
  }
  function observe() {
    const { snapshot: s, link } = feed.get();
    if (!s || s.readOnly) {
      if (state.stage !== 'hidden') reset();
      return;
    }
    if (link !== 'live') {
      forgetMenu();
      show(submission ? 'sending' : 'confirming');
      return;
    }
    if (submission) return;
    if (receipt) {
      const [generation, revision] = receipt.cursor.split(':');
      if (s.generation !== generation || s.revision < Number(revision) ||
        s.revision === Number(revision) && s.cursor !== receipt.cursor) {
        return unavailable('storage_unknown');
      }
      const { kind, option } = receipt;
      if (reviewDecisions.some(k => k === kind)) {
        const expected = kind === 'hold_review' ? 'held' : kind === 'request_changes' ? 'changes_requested' : null;
        const bound = s.tasks.find(t => t.id === option.taskId && t.attempt?.id === option.attemptId);
        const review = s.reviews.find(r => r.taskId === option.taskId);
        if (!bound || !review || s.cursor !== receipt.cursor || review.disposition !== expected) {
          receipt = undefined;
          return unavailable('storage_unknown');
        }
      }
      notice = { severity: 'success', message: appliedLabel[kind], subject: receipt.subject };
      receipt = undefined;
    }
    if (signature !== fingerprint(s)) void load(s);
  }
  function conclude(option: ActionOption, result: ActionResult, subject: string) {
    if (result.status === 'applied' && result.cursor) {
      receipt = { kind: option.kind, cursor: result.cursor, subject, option };
      return;
    }
    notice = {
      subject, severity: result.status === 'held' ? 'warning' : 'error',
      message: (result.status === 'held' ? '操作未確定：' : '操作できませんでした。') + operationReason[result.reason ?? 'storage_unknown'],
    };
  }
  async function submit(option: ActionOption): Promise<ActionResult | undefined> {
    const { snapshot: s, link } = feed.get();
    const { menu, stage } = state;
    if (!s || s.readOnly || link !== 'live' || submission || stage !== 'ready' || !menu || !csrf
      || menu.cursor !== s.cursor || !menu.actions.includes(option) || signature !== fingerprint(s)) return;
    const reason = blocked(s, option, Date.now(), menu);
    if (reason !== null) { notice = problem(reason); show('ready', menu); return; }

    const project = s.projects.find(p => p.id === option.projectId);
    const issue = project?.issues.find(i => i.id === option.issueId);
    const candidate = project && (option.kind === 'register_project' || option.kind === 'fetch_issues')
      ? canarySlot(project)?.name : null;
    const subject = issue?.title ?? project?.repository ?? candidate ?? option.projectId;
    const intent: ActionRequest = { cursor: s.cursor, optionId: option.id, requestId: crypto.randomUUID() };
    const token = csrf;
    forgetMenu();
    const current = new AbortController();
    submission = current;
    notice = undefined;
    show('sending');
    const timer = setTimeout(() => current.abort(), 20_000);
    try {
      const response = await request(actionPath, {
        ...requestDefaults, method: 'POST', signal: current.signal, body: JSON.stringify(intent),
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Preview-CSRF': token },
      });
      if (current !== submission) return;
      if (response.status === 401) { feed.expire(); return; }
      if (response.status !== 200) {
        const code = errorCode(response.status);
        notice = problem(code === 'storage_unknown' && option.kind === 'publish' ? 'publication_unknown' : code);
        if (code !== 'storage_unknown') return { status: 'rejected', reason: code, cursor: null };
        return;
      }
      const result = decodeActionResult(await json(response), s);
      if (current === submission && !current.signal.aborted) { conclude(option, result, subject); return result; }
      else if (current === submission) notice = problem(option.kind === 'publish' ? 'publication_unknown' : 'storage_unknown');
    } catch {
      if (current === submission) notice = problem(option.kind === 'publish' ? 'publication_unknown' : 'storage_unknown');
    } finally {
      clearTimeout(timer);
      if (submission === current) {
        submission = undefined;
        show('confirming');
        // One authenticated reread, never a blind replay. A response by
        // itself cannot set "approved", "published" or the visible revision.
        await feed.refresh();
      }
    }
  }

  // refresh() starts an SSE subscription; it does not promise the first live
  // frame or the newly authorized menu. Never post the next item until both
  // are current. Suspension/expiry clears the entire run via reset().
  async function settledMenu() {
    await new Promise<void>(resolve => {
      function check() {
        if (!run || state.stage === 'ready' || state.stage === 'unavailable') finish();
      }
      function finish() { clearTimeout(timer); listeners.delete(check); resolve(); }
      const timer = setTimeout(finish, 25_000);
      listeners.add(check);
      check();
    });
  }
  async function sendBatch(items: BatchItem[]) {
    const { snapshot: initial, link } = feed.get();
    const { menu, stage } = state;
    if (run || submission || !initial || initial.readOnly || link !== 'live' || stage !== 'ready'
      || !menu || menu.cursor !== initial.cursor || signature !== fingerprint(initial)) return;
    const plan = planBatch(initial, menu, items);
    if (!plan) return;
    const { kind } = plan;
    const token = { stop: false };
    run = token;
    notice = undefined;
    const results: BatchView['results'] = plan.rows.map(({ id, label, reason }) =>
      ({ id, label, state: reason ? 'skipped' : 'waiting', reason }));
    function publish() {
      batch = { kind, running: run === token, results: results.map(r => ({ ...r })) };
      show(state.stage, state.menu);
    }
    let cursor = initial.cursor;
    try {
      for (const [index, row] of plan.rows.entries()) {
        if (run !== token || token.stop) break;
        if (row.reason || !row.option) continue;
        const item = results[index]!;
        const { snapshot: s, link: live } = feed.get();
        const next = state.menu;
        if (!s || live !== 'live' || !next || s.cursor !== cursor || next.cursor !== cursor
          || signature !== fingerprint(s) || state.stage !== 'ready') break;
        const [match] = preflight(s, next, [row], choiceKey(row.option));
        if (!match?.option || match.reason || binding(s, next, match.option) !== row.binding) {
          item.state = 'skipped';
          item.reason = match?.reason ?? 'stale';
          if (item.reason === 'forbidden' || item.reason === 'stale' || !match?.option) break;
          continue;
        }
        item.state = 'sending';
        publish();
        // Reuse single-item transport, including its once-only intent and
        // mandatory authenticated reread even on an ambiguous response.
        const result = await submit(match.option);
        if (run !== token) return;
        await settledMenu();
        if (run !== token) return;
        const exact = !!result?.cursor && result.cursor === state.menu?.cursor
          && result.cursor === feed.get().snapshot?.cursor && feed.get().link === 'live' && state.stage === 'ready';
        if (!result || (result.status === 'applied' && !exact) || result.reason === 'storage_unknown') {
          item.state = 'unknown';
          item.reason = 'storage_unknown';
          break;
        }
        item.state = result.status;
        item.reason = result.reason;
        if (!exact || !result.cursor || result.reason === 'stale' || result.reason === 'forbidden') break;
        cursor = result.cursor;
      }
    } finally {
      if (run === token) {
        for (const item of results) {
          if (item.state === 'waiting') { item.state = 'stopped'; item.reason = token.stop ? null : 'stale'; }
          if (item.state === 'sending') { item.state = 'unknown'; item.reason = 'storage_unknown'; }
        }
        run = undefined;
        if (state.stage !== 'unavailable') notice = undefined;
        publish();
      }
    }
  }

  return {
    async send(option: ActionOption) { if (!run) await submit(option); },
    sendBatch,
    stopBatch() { if (run) run.stop = true; },
    dismissBatch() { if (!run) { batch = undefined; show(state.stage, state.menu); } },
    get: () => state,
    dismiss() { notice = undefined; show(state.stage, state.menu); },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start() {
      const unsubscribe = feed.subscribe(observe);
      observe();
      return () => { unsubscribe(); reset(); };
    },
  };
}
