import type { IncomingMessage, ServerResponse } from 'node:http';
import { openLoopback, token } from './loopback.ts';
import { actionPath, reviewActions, type ActionKind, type ActionPort } from './actions-contract.ts';
import { actionLane } from './action-http.ts';
import { historyPaths, statusPaths, type RuntimeSnapshot } from './contract.ts';
import { decodeSnapshot } from './decode.ts';
import { decodeDetail, decodeDetailRequest, detailBytes, detailHeader, detailPath } from './detail-contract.ts';
import type { Scope } from './projection.ts';
import type { RuntimeStatus } from './store.ts';
import { StatusStream } from './stream.ts';

export type StatusOptions = {
  display: Pick<RuntimeStatus, 'read' | 'publicStatus' | 'continuous'> & Partial<Pick<RuntimeStatus, 'detail'>>;
  scope: Scope;
  /** Both are opt-in and must come from the isolated synthetic controller. */
  actions?: ActionPort;
  capabilities?: readonly ActionKind[];
  webRoot?: string;
  intervalMs?: number;
  ttlMs?: number;
};

/**
 * Single-use synthetic loopback preview. Read-only unless an explicit
 * controller and grants are supplied. No disk-backed credentials or CORS.
 */
export async function openStatusServer(options: StatusOptions) {
  const { display, intervalMs = 2000, ttlMs = 1_800_000 } = options;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 5000) throw new Error('preview_interval');
  const scope = Object.freeze({ projects: Object.freeze([...options.scope.projects]),
    accounts: Object.freeze([...options.scope.accounts]) });
  if (Boolean(options.actions) !== Boolean(options.capabilities)) throw new Error('preview_capabilities');
  const csrf = token();
  const lane = options.actions && options.capabilities
    ? actionLane(options.actions, scope, options.capabilities, read, csrf) : undefined;
  const materials = lane?.enabled && reviewActions.some(kind => options.capabilities?.includes(kind));
  const viewers = new Set<StatusStream>();
  let previous: RuntimeSnapshot | undefined;
  function read() {
    const data = display.read(scope);
    // An operations fixture may also be inspected through an explicitly
    // read-only server. Remove interactive-only facts on a validated copy;
    // neither the source nor a later operations session may be mutated here.
    const view = !materials && data.readOnly === false ? decodeSnapshot(data) : data;
    if (!materials) for (const review of view.reviews) {
      delete review.brief;
      delete review.disposition;
    }
    if (!lane?.enabled && view.readOnly === false) {
      view.readOnly = true;
      for (const project of view.projects) for (const issue of project.issues) delete issue.plan;
      for (const review of view.reviews) delete review.independent;
    }
    const frame = decodeSnapshot(view, previous);
    if (frame.projects.some(p => !scope.projects.includes(p.id))
      || frame.accounts.some(a => !scope.accounts.includes(a.id))) throw new Error('preview_scope');
    previous = frame;
    return frame;
  }
  function summary() {
    // Keep the canonical frame intact for other viewers and same-revision checks.
    const frame = structuredClone(read());
    for (const task of frame.tasks) if (task.attempt?.session) delete task.attempt.session.history;
    return frame;
  }
  function detail(req: IncomingMessage, res: ServerResponse, authorized: () => boolean) {
    if (!display.detail) return res.writeHead(404).end();
    const raw = req.headers[detailHeader];
    if (typeof raw !== 'string' || raw.length > 1024 || req.headersDistinct[detailHeader]?.length !== 1)
      return res.writeHead(400).end();
    let request;
    try {
      request = decodeDetailRequest(JSON.parse(raw));
      if (JSON.stringify(request) !== raw) return res.writeHead(400).end();
    } catch { return res.writeHead(400).end(); }
    try {
      const frame = read();
      if (!authorized()) return res.writeHead(401).end();
      if (request.cursor !== frame.cursor || !scope.projects.includes(request.projectId)
        || !scope.accounts.includes(request.accountId)) return res.writeHead(409).end();
      const record = display.detail(scope, structuredClone(request));
      const body = JSON.stringify(decodeDetail(record, request, frame, !materials));
      if (!authorized()) return res.writeHead(401).end();
      if (Buffer.byteLength(body) > detailBytes) return res.writeHead(503).end();
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
    } catch {
      // Stale selection, missing evidence and foreign bindings share one empty response.
      return res.writeHead(authorized() ? 409 : 401).end();
    }
  }
  function subscribe(request: IncomingMessage, response: ServerResponse, authorized: () => boolean) {
    if (viewers.size >= 8) return response.writeHead(429).end();
    const stream = new StatusStream({ sink: response, read: request.url === historyPaths.events ? read : summary, authorized,
      previousId: request.headers['last-event-id'] as string | undefined,
      continuous: (cursor, revision) => display.continuous(cursor, revision) });
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
    viewers.add(stream);
    const tick = () => {
      stream.tick();
      if (stream.closed) stop();
    };
    const every = setInterval(tick, intervalMs);
    function stop() {
      clearInterval(every);
      viewers.delete(stream);
    }
    response.once('close', stop);
    response.on('drain', () => stream.drain());
    tick();
  }

  return openLoopback({
    realm: 'preview', ttlMs, webRoot: options.webRoot,
    lane: lane && { ...lane, path: actionPath, csrf },
    publicStatus: () => display.publicStatus(),
    allowAsset: path => !!materials || !/^\/assets\/(?:brief-articles|review-samples)-/.test(path),
    onRevoke() {
      for (const stream of viewers) stream.expire();
      viewers.clear();
    },
    read(req, res, authorized) {
      if (req.url === detailPath) return detail(req, res, authorized);
      if (req.url === statusPaths.events || req.url === historyPaths.events) return subscribe(req, res, authorized);
      if (req.url !== statusPaths.snapshot && req.url !== historyPaths.snapshot) return res.writeHead(404).end();
      const body = JSON.stringify(req.url === historyPaths.snapshot ? read() : summary());
      if (!authorized()) return res.writeHead(401).end();
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
    },
  });
}
