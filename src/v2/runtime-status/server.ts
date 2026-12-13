import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { actionPath, reviewActions, type ActionKind, type ActionPort } from './actions-contract.ts';
import { actionLane } from './action-http.ts';
import { statusPaths, type RuntimeSnapshot } from './contract.ts';
import { decodeSnapshot } from './decode.ts';
import type { Scope } from './projection.ts';
import type { RuntimeStatus } from './store.ts';
import { StatusStream } from './stream.ts';

export type StatusOptions = {
  display: Pick<RuntimeStatus, 'read' | 'publicStatus' | 'continuous'>;
  scope: Scope;
  /** Both are opt-in and must come from the isolated synthetic controller. */
  actions?: ActionPort;
  capabilities?: readonly ActionKind[];
  webRoot?: string;
  intervalMs?: number;
  ttlMs?: number;
};

const token = () => randomBytes(32).toString('base64url');
const same = (input: string, expected: string) => /^[A-Za-z0-9_-]{43}$/.test(input)
  && expected.length === 43 && timingSafeEqual(Buffer.from(input), Buffer.from(expected));
const bootstrap = '<!doctype html><html lang="ja"><meta charset="utf-8"><title>合成プレビュー</title>'
  + '<p>接続を確認しています。</p><script src="/bootstrap.js"></script></html>';
// The only script that can see the one-use fragment. No storage, logging,
// query tokens, redirects to other origins, or token embedded in HTML.
const exchange = `(async () => {
  const key = location.hash.slice(1);
  history.replaceState(null, '', '/bootstrap');
  const r = await fetch('/api/v2/bootstrap', { method: 'POST', redirect: 'error',
    headers: { 'X-Preview-CSRF': key }, credentials: 'same-origin' });
  if (!r.ok) throw Error();
  location.replace('/');
})().catch(() => { document.querySelector('p').textContent = '接続用リンクが無効です。'; });`;

function headers(response: ServerResponse) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    + "font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

function asset(root: string | undefined, path: string, response: ServerResponse) {
  if (!root || path !== '/' && !/^\/(?:assets\/[a-zA-Z0-9_+.-]+\.(?:js|css|woff2)|licenses\/[a-zA-Z0-9_+.-]+\.txt)$/.test(path)) {
    return response.writeHead(404).end();
  }
  const file = join(root, path === '/' ? 'index.html' : path);
  try {
    const meta = lstatSync(file);
    if (!meta.isFile() || meta.nlink !== 1 || meta.size > 12 * 1024 * 1024 || realpathSync(file) !== file) throw Error();
  } catch { return response.writeHead(404).end(); }
  response.writeHead(200, { 'Content-Type': mime[extname(file)]! });
  const stream = createReadStream(file);
  stream.on('error', () => response.destroy());
  response.once('close', () => stream.destroy());
  stream.pipe(response);
}

/**
 * Single-use synthetic loopback preview. Read-only unless an explicit
 * controller and grants are supplied. No disk-backed credentials or CORS.
 */
export async function openStatusServer(options: StatusOptions) {
  const { display, intervalMs = 2000, ttlMs = 1_800_000 } = options;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 3_600_000
    || !Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 5000) throw new Error('preview_interval');
  const scope = Object.freeze({ projects: Object.freeze([...options.scope.projects]),
    accounts: Object.freeze([...options.scope.accounts]) });
  if (Boolean(options.actions) !== Boolean(options.capabilities)) throw new Error('preview_capabilities');
  const csrf = token();
  const lane = options.actions && options.capabilities
    ? actionLane(options.actions, scope, options.capabilities, read, csrf) : undefined;
  const materials = lane?.enabled && reviewActions.some(kind => options.capabilities?.includes(kind));
  const root = options.webRoot ? realpathSync(options.webRoot) : undefined;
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
  const started = performance.now();
  const once = token();
  let used = false;
  const session = token();
  const cookie = 'preview_' + token().slice(0, 12);
  let expires = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let revoked = false;

  function revoke() {
    revoked = true;
    if (timer) clearTimeout(timer);
    for (const stream of viewers) stream.expire();
    viewers.clear();
  }

  function authorized(request: IncomingMessage) {
    const cookies = (request.headers.cookie ?? '').split(';').map(item => item.trim())
      .filter(item => item.startsWith(cookie + '='));
    return !revoked && used && performance.now() < expires && cookies.length === 1
      && same(cookies[0]!.slice(cookie.length + 1), session);
  }

  function subscribe(request: IncomingMessage, response: ServerResponse) {
    if (viewers.size >= 8) return response.writeHead(429).end();
    const stream = new StatusStream({ sink: response, read, authorized: () => authorized(request),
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

  const server = createServer({
    maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5000, connectionsCheckingInterval: 1000,
  }, (req, res) => {
    headers(res);
    const fail = (status: number) => {
      if (!req.complete) res.shouldKeepAlive = false;
      return res.writeHead(status).end();
    };
    const path = req.url ?? '';
    const h = req.headers;
    if (!host || req.headersDistinct.host?.length !== 1 || h.host !== host || req.socket.remoteAddress !== '127.0.0.1' || h.forwarded !== undefined
      || Object.keys(h).some(key => key.startsWith('x-forwarded-'))
      || h.origin !== undefined && h.origin !== origin || h.authorization !== undefined) return fail(403);
    if (!path.startsWith('/') || /[?#%\\]/.test(path)
      || h['transfer-encoding'] !== undefined || ((h['content-length'] ?? '0') !== '0'
        && !(lane && path === actionPath && req.method === 'POST'))) return fail(400);
    try {
      if (lane && path === actionPath) {
        if (!authorized(req)) return fail(401);
        if (h['sec-fetch-site'] !== 'same-origin') return fail(403);
        if (req.method === 'POST') {
          const key = h['x-preview-csrf'];
          if (h.origin !== origin || typeof key !== 'string' || !same(key, csrf)) return fail(403);
        } else if (req.method !== 'GET') return fail(405);
        return lane.serve(req, res, () => authorized(req));
      }
      if (path === '/api/v2/bootstrap') {
        if (req.method !== 'POST') return fail(405);
        const key = h['x-preview-csrf'];
        if (h.origin !== origin || h['sec-fetch-site'] !== 'same-origin' || typeof key !== 'string'
          || used || revoked || performance.now() - started >= 120_000 || !same(key, once)) return fail(403);
        used = true;
        expires = performance.now() + ttlMs;
        timer = setTimeout(revoke, ttlMs);
        res.setHeader('Set-Cookie', cookie + '=' + session + '; Path=/; HttpOnly; SameSite=Strict');
        return fail(204);
      }
      if (req.method !== 'GET') return fail(405);
      if (path === '/bootstrap' || path === '/bootstrap.js') {
        const script = path === '/bootstrap.js';
        return res.writeHead(200, { 'Content-Type': mime[script ? '.js' : '.html']! }).end(script ? exchange : bootstrap);
      }
      if (path === '/api/v2/status') {
        const { status } = display.publicStatus();
        if (!['paused', 'reconciling', 'running', 'idle'].includes(status)) return fail(503);
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ version: 1, status }));
      }
      if (!authorized(req)) return fail(401);
      // The article and image chunks are synthetic, but do not offer them
      // to an authenticated session without any review capability either.
      if (!materials && /^\/assets\/(?:brief-articles|review-samples)-/.test(path)) return fail(404);
      if (!path.startsWith('/api/')) return asset(root, path, res);
      if (h['sec-fetch-site'] !== 'same-origin') return fail(403);
      if (path === statusPaths.events) return subscribe(req, res);
      if (path !== statusPaths.snapshot) return fail(404);
      const body = JSON.stringify(read());
      if (!authorized(req)) return fail(401);
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
    } catch {
      if (res.headersSent) res.destroy();
      else fail(503);
    }
  });
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('preview_listen');
  const host = '127.0.0.1:' + address.port;
  const origin = 'http://' + host;
  return { origin, url: origin + '/bootstrap#' + once, revoke,
    async close() {
      revoke();
      const done = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await done;
      await lane?.drain();
    } };
}
