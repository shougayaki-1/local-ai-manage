import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { actionKinds, type ActionGrant, type ActionKind, type ActionMenu, type ActionPort, type ActionRequest } from './actions-contract.ts';
import { decodeActionMenu, decodeActionResult } from './decode-actions.ts';
import { cursorPattern } from './decode.ts';
import type { RuntimeSnapshot } from './contract.ts';
import type { Scope } from './projection.ts';

const maxBody = 1024;
const json = { 'Content-Type': 'application/json; charset=utf-8' };

async function parse(request: IncomingMessage): Promise<ActionRequest | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBody) return null;
    chunks.push(chunk);
  }
  if (!request.complete || size !== Number(request.headers['content-length'])) return null;
  const text = Buffer.concat(chunks).toString('utf8');
  let data: ActionRequest;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data || typeof data !== 'object' || Object.keys(data).length !== 3
    || !['cursor', 'optionId', 'requestId'].every(key => Object.hasOwn(data, key))
    || typeof data.cursor !== 'string' || !cursorPattern.test(data.cursor)
    || typeof data.optionId !== 'string' || !/^[a-f0-9]{64}$/.test(data.optionId)
    || typeof data.requestId !== 'string'
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(data.requestId)) return null;
  // Only three ASCII identifiers are legal. Refuse duplicate keys and escapes,
  // while permitting insignificant JSON whitespace and any field order.
  if (text.replace(/[ \t\n\r]/g, '') !== JSON.stringify(data)) return null;
  return Object.freeze(data);
}

/**
 * One operator session, one bounded submission lane. No waiting queue and no
 * implicit retries when a response is lost. Do not free the slot on disconnect:
 * wait until the controller has settled before admitting another command.
 */
export function actionLane(port: ActionPort, scope: Scope, capabilities: readonly ActionKind[],
  read: () => RuntimeSnapshot, csrf: string) {
  if (!Array.isArray(capabilities) || capabilities.length > actionKinds.length
    || ![...capabilities].every(kind => actionKinds.includes(kind))
    || new Set(capabilities).size !== capabilities.length) throw new Error('preview_capabilities');
  const permission = {
    projects: Object.freeze([...scope.projects]), accounts: Object.freeze([...scope.accounts]),
    capabilities: Object.freeze([...capabilities]),
  };
  let pending: Promise<void> | undefined;
  // Retain just the last bounded menu. Its presence can veto a stale target,
  // never authorize an action without a fresh controller check.
  let offered: ActionMenu | undefined;

  function serve(req: IncomingMessage, res: ServerResponse, authorized: () => boolean) {
    const grant: ActionGrant = Object.freeze({ ...permission, authorized });
    const fail = (status: number) => {
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if (!req.complete) res.shouldKeepAlive = false;
      res.writeHead(status).end();
    };
    if (!grant.capabilities.length) return fail(403);
    const post = req.method === 'POST';
    if (post) {
      const h = req.headers;
      if (h['content-encoding'] !== undefined || req.headersDistinct['content-type']?.length !== 1
        || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'] ?? '')) return fail(415);
      if (!/^[1-9]\d*$/.test(h['content-length'] ?? '')) return fail(400);
      if (Number(h['content-length']) > maxBody) return fail(413);
      if (pending) return fail(429);
    }

    async function run() {
      const command = post ? await parse(req) : null;
      if (post && !command) return fail(400);
      if (!authorized() || res.destroyed) return fail(401);
      const frame = read();
      if (frame.readOnly) return fail(403);
      if (command && command.cursor !== frame.cursor) return fail(409);
      // Rebuild from the committed tip on every request. A valid opaque ID is
      // neither permission to act nor proof that the displayed target is current.
      const menu = decodeActionMenu(port.menu(grant), frame);
      if (menu.actions.some(o => !grant.capabilities.includes(o.kind) || !grant.projects.includes(o.projectId)
        || (o.route && (!o.route.accountId || !grant.accounts.includes(o.route.accountId))))) return fail(403);
      if (!command) {
        const body = JSON.stringify(menu);
        if (!authorized()) return fail(401);
        offered = menu;
        res.writeHead(200, { ...json, 'X-Preview-CSRF': csrf }).end(body);
        return;
      }
      if (!authorized()) return fail(401);
      const selected = menu.actions.find(o => o.id === command.optionId);
      if (!selected) return fail(409);
      if (!selected.available) return fail(403);
      if (offered?.cursor !== command.cursor
        || !isDeepStrictEqual(offered.actions.find(o => o.id === selected.id), selected)) return fail(409);
      // The trusted controller still rechecks the live grant and exact bindings
      // at its own admission/commit boundaries. Never send client launch data.
      const raw = await port.execute(grant, command);
      if (!authorized() || res.destroyed) return fail(401);
      const result = decodeActionResult(raw, frame);
      if (result.cursor !== null && read().cursor !== result.cursor) return fail(503);
      if (!authorized()) return fail(401);
      res.writeHead(200, json).end(JSON.stringify(result));
    }

    const done = run().catch(() => { fail(authorized() ? 503 : 401); });
    if (post) pending = done.finally(() => { pending = undefined; });
  }
  return { serve, drain: async () => { await pending; }, enabled: permission.capabilities.length > 0 };
}
