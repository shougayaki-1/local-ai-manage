import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { openLoopback, token } from '../runtime-status/loopback.ts';
import { decodePilot, isPilotRequest, pilotPath, type PilotController, type PilotView } from './gui-contract.ts';

const json = { 'Content-Type': 'application/json; charset=utf-8' };
const maxBytes = 256;

async function command(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > maxBytes) return null;
    chunks.push(chunk);
  }
  if (!req.complete || size !== Number(req.headers['content-length'])) return null;
  const text = Buffer.concat(chunks).toString('utf8');
  let data: unknown;
  try { data = JSON.parse(text); } catch { return null; }
  // Even duplicate keys and escaped aliases are outside this tiny wire format.
  if (!isPilotRequest(data) || text.replace(/[ \t\n\r]/g, '') !== JSON.stringify(data)) return null;
  return Object.freeze(data);
}

// Only the separately built, trusted installation; never serve the Worker worktree.
// The marker prevents accidental use of a mock/runtime build, not proof of trust.
function pilotAssets(path: string) {
  const root = realpathSync(path);
  const index = join(root, 'index.html');
  const info = lstatSync(index);
  if (!info.isFile() || info.nlink !== 1 || info.size > 16_384 || !readFileSync(index, 'utf8')
    .includes('<meta name="lam-app" content="pilot-v1"')) throw Error('pilot_assets');
  return root;
}

/** Explicit assembly only. No public status, generic actions or automatic retry.
 * The durable controller, not this ephemeral browser capability, owns idempotency. */
export async function openPilotServer(controller: PilotController, options: { webRoot?: string; ttlMs?: number } = {}) {
  const csrf = token();
  const webRoot = options.webRoot === undefined ? undefined : pilotAssets(options.webRoot);
  let last: PilotView | undefined;
  let offered: PilotView | undefined;
  let pending: Promise<void> | undefined;
  let consumed = false;

  function read() {
    last = decodePilot(controller.view(), last);
    return last;
  }

  function serve(req: IncomingMessage, res: ServerResponse, authorized: () => boolean) {
    function fail(status: number) {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if (!req.complete) res.shouldKeepAlive = false;
      res.writeHead(status).end();
    }

    if (req.method === 'GET') {
      const frame = read();
      if (!authorized()) return fail(401);
      if (frame.requestAvailable && !consumed) {
        offered = frame;
        res.setHeader('X-Pilot-CSRF', csrf);
      } else offered = undefined;
      res.writeHead(200, json).end(JSON.stringify(frame));
      return;
    }

    const h = req.headers;
    if (h['content-encoding'] !== undefined || req.headersDistinct['content-type']?.length !== 1
      || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? '')) return fail(415);
    if (!/^[1-9]\d*$/.test(h['content-length'] ?? '')) return fail(400);
    if (Number(h['content-length']) > maxBytes) return fail(413);
    if (pending) return fail(429);
    if (consumed) return fail(409);

    async function submit() {
      const input = await command(req);
      if (!input) return fail(400);
      if (!authorized() || res.destroyed) return fail(401);
      const before = read();
      if (before.generation !== input.generation || before.revision !== input.revision) return fail(409);
      if (!before.requestAvailable) return fail(403);
      if (offered?.generation !== input.generation || offered.revision !== input.revision) return fail(409);
      if (!authorized() || res.destroyed) return fail(401);
      consumed = true;
      offered = undefined;
      // Keep the slot even on disconnect. A rejected promise may be a lost
      // acknowledgement; recovery is a read, never a second execution request.
      const receipt = decodePilot(await controller.request(input, authorized), before);
      if (!authorized() || res.destroyed) return fail(401);
      const after = read();
      if (receipt.revision <= before.revision || receipt.requestAvailable || after.requestAvailable
        || receipt.revision > after.revision) return fail(503);
      // Never return an uncommitted receipt. The authoritative tip may already
      // be ahead of it when the Worker immediately reports progress.
      if (receipt.revision === after.revision) decodePilot(after, receipt);
      if (!authorized()) return fail(401);
      res.writeHead(200, json).end(JSON.stringify(after));
    }
    pending = submit().catch(() => fail(authorized() ? 503 : 401)).finally(() => { pending = undefined; });
  }

  return openLoopback({
    realm: 'pilot', webRoot, ttlMs: options.ttlMs ?? 900_000,
    lane: { path: pilotPath, csrf, serve, drain: async () => { await pending; } },
  });
}
