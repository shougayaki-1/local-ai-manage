// Standalone SIWC eligibility probe. Production launcher provides fixed local
// permissions/handoff; test ports are never selectable from its CLI.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { request } from 'node:https';

export const issuer = 'https://auth.openai.com';
export const authorizationEndpoint = issuer + '/api/accounts/authorize';
export const tokenEndpoint = issuer + '/api/accounts/oauth/token';
export const jwksEndpoint = issuer + '/.well-known/jwks.json';
export const callbackPort = 49161;
export const callbackPath = '/auth/callback';
export const callbackUri = 'http://127.0.0.1:' + callbackPort + callbackPath;
const completionPath = '/complete';
export const planScopes = Object.freeze(['openid', 'profile', 'email', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']);
const resource = 'https://api.openai.com/v1';
const maxRemoteBytes = 64 * 1024;
const remoteTimeout = 10_000;
const maxIdLifetime = 24 * 60 * 60;
const issuedFormat = /^oaiapp_[A-Za-z0-9_-]{4,200}$/;
const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const issuerClient = value => typeof value === 'string' && issuedFormat.test(value);
const require = value => { if (!value) throw Error('registration_probe_rejected'); };
const object = x => x && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype;

export function isCleanRegistrationEnv(env, argv, platform) {
  const cf = '__CF_USER_TEXT_ENCODING';
  return argv.length === 0 && env.PATH === '/usr/bin:/bin' && Object.keys(env).every(name => name === 'PATH'
    || platform === 'darwin' && name === cf && /^0x[0-9a-f]{1,8}:0x[0-9a-f]{1,8}:0x[0-9a-f]{1,8}$/i.test(env[cf]));
}

function json(bytes) {
  const raw = text.decode(bytes);
  const root = JSON.parse(raw);
  const token = /"(?:\\[\s\S]|[^"\\])*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\]:,]/gu;
  let level = 0;
  const levels = [];
  let previous;
  for (const t of raw.match(token) ?? []) {
    if (t === '{' || t === '[') {
      require(++level < 20);
      levels.push(new Set());
    } else if (t === '}' || t === ']') {
      level--;
      levels.pop();
    } else if (t === ':') {
      const key = JSON.parse(previous);
      const fields = levels.at(-1);
      require(typeof key === 'string' && fields && !fields.has(key));
      fields.add(key);
    }
    previous = t;
  }
  return root;
}

const opaque = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
  && /^[A-Za-z0-9._~+\/=-]+$/.test(value);
const random = () => randomBytes(32).toString('base64url');
function constant(a, b) {
  const first = Buffer.from(a), second = Buffer.from(b);
  return first.length === second.length && timingSafeEqual(first, second);
}

export function authorizationUrl(host, handshake) {
  const url = new URL(authorizationEndpoint);
  url.search = new URLSearchParams({
    client_id: 'dynamic_agent_client', agent_name_hint: 'Local AI Manage', ext_agent_host_id: host,
    response_type: 'code', redirect_uri: callbackUri, scope: planScopes.join(' '), resource,
    state: handshake.state, nonce: handshake.nonce, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(handshake.verifier).digest('base64url'),
  }).toString();
  return url;
}

export function classifyCallback(path, currentState) {
  try {
    require(typeof path === 'string' && path.length <= 12_288
      && path.startsWith(callbackPath + '?') && !/[\u0000-\u0020\u007f#]/u.test(path));
    const params = new URLSearchParams(path.slice(callbackPath.length + 1));
    const map = new Map();
    for (const [k, v] of params) {
      // RFC 6749 §4.1.2: ignore extensions we do not interpret.
      if (!['state', 'code', 'client_id', 'scope', 'error', 'error_description', 'error_uri', 'iss'].includes(k)) continue;
      require(!map.has(k));
      map.set(k, v);
    }
    const state = map.get('state');
    require(opaque(state, 128) && constant(state, currentState));
    // When an authorization response identifies its issuer, require the
    // exact fixed provider URI (RFC 9207); never use it to select endpoints.
    require(!map.has('iss') || map.get('iss') === issuer);
    if (map.has('error')) {
      if (map.has('code') || map.has('client_id')) return { kind: 'uncertain' };
      return { kind: map.get('error') === 'access_denied' ? 'declined' : 'uncertain' };
    }
    const code = map.get('code'), client = map.get('client_id');
    return !map.has('error_description') && !map.has('error_uri') && opaque(code, 8192) && issuerClient(client)
      ? { kind: 'code', code, client } : { kind: 'uncertain' };
  } catch { return { kind: 'ignore' }; }
}

export async function createLoopbackReceiver(state, { port = callbackPort, deadline = 5 * 60_000 } = {}) {
  let sealed = false;
  let completedResponse;
  let resolve;
  const outcome = new Promise(done => { resolve = done; });
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 3000, headersTimeout: 3000 }, (req, res) => {
    res.setHeader('content-type', 'text/plain; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('connection', 'close');
    if (req.method !== 'GET' || req.socket.remoteAddress !== '127.0.0.1'
      || req.headers.host !== '127.0.0.1:' + boundPort() || req.headers['transfer-encoding']
      || req.headers['content-length'] && req.headers['content-length'] !== '0') {
      res.writeHead(404).end('Not found.');
      return;
    }
    if (sealed && completedResponse && req.url === completionPath) {
      const result = completedResponse;
      completedResponse = undefined;
      res.writeHead(200).end('Return to the terminal. This tab can be closed.', () => resolve(result));
      return;
    }
    const result = sealed ? { kind: 'ignore' } : classifyCallback(req.url, state);
    if (result.kind === 'ignore') {
      res.writeHead(404).end('Not found.');
      return;
    }
    sealed = true;
    completedResponse = result;
    // Only an exact same-loopback redirect without any input values. This
    // cleans the visible address, not old browser history or diagnostics.
    res.writeHead(303, { location: completionPath }).end('Returning to the terminal.');
    // If the browser doesn't follow, hold rather than exchange.

  });
  let timer;
  const boundPort = () => {
    const info = server.address();
    return info && typeof info !== 'string' ? info.port : -1;
  };
  function close() {
    sealed = true;
    clearTimeout(timer);
    // A blocked client must not keep the registration process alive.
    server.close();
    server.closeAllConnections();
    completedResponse = undefined;
    resolve({ kind: 'uncertain' });
  }
  server.setTimeout(3000, socket => socket.destroy());
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.removeListener('error', fail);
      server.on('error', close);
      done();
    });
  });
  timer = setTimeout(close, deadline);
  return { outcome, close, port: boundPort() };
}

function httpsJson(endpoint, body) {
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (error, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(Error('provider_result_unavailable'));
      else resolve(result);
    };
    const fail = () => finish(true);
    const req = request(endpoint, {
      method: body ? 'POST' : 'GET', agent: false, rejectUnauthorized: true, minVersion: 'TLSv1.2',
      headers: body ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': body.byteLength,
        accept: 'application/json', 'accept-encoding': 'identity' }
        : { accept: 'application/json', 'accept-encoding': 'identity' },
    }, res => {
      // Native https.request does not follow redirects. Reject compression and
      // all non-200 responses without reading or printing their bodies.
      if (res.statusCode !== 200 || !/^application\/json(?:\s*;|$)/i.test(res.headers['content-type'] ?? '')
        || res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity'
        || Number(res.headers['content-length']) > maxRemoteBytes) {
        res.destroy();
        fail();
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > maxRemoteBytes) { res.destroy(); fail(); }
        else chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('aborted', fail);
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        try { finish(false, json(bytes)); }
        catch { fail(); }
        finally { bytes.fill(0); chunks.forEach(chunk => chunk.fill(0)); }
      });
    });
    const timer = setTimeout(() => { fail(); req.destroy(); }, remoteTimeout);
    req.on('error', fail);
    req.end(body);
  });
}
export const readProviderJwks = () => httpsJson(jwksEndpoint);
const exchangeFields = (code, verifier, client) => ({
  grant_type: 'authorization_code', code, client_id: client, code_verifier: verifier, redirect_uri: callbackUri, resource,
});
export async function exchangeCode(code, verifier, client) {
  require(opaque(code, 8192) && opaque(verifier, 128) && issuerClient(client));
  const body = Buffer.from(new URLSearchParams(exchangeFields(code, verifier, client)).toString());
  try { return await httpsJson(tokenEndpoint, body); }
  finally { body.fill(0); }
}

function base64url(segment, maxBytes) {
  require(/^[A-Za-z0-9_-]+$/.test(segment) && segment.length <= Math.ceil(maxBytes * 4 / 3));
  const bytes = Buffer.from(segment, 'base64url');
  require(bytes.length <= maxBytes && bytes.toString('base64url') === segment);
  return bytes;
}

export function validatedSubject(jwt, keys, { client, nonce, now = Math.floor(Date.now() / 1000) }) {
  require(typeof jwt === 'string' && jwt.length <= 32_768 && issuerClient(client)
    && opaque(nonce, 128) && Number.isSafeInteger(now));
  const segments = jwt.split('.');
  require(segments.length === 3);
  const [h, p, s] = segments;
  const header = json(base64url(h, 2048));
  require(object(header) && header.alg === 'RS256' && opaque(header.kid, 256)
    && Object.keys(header).every(x => ['typ', 'alg', 'kid'].includes(x))
    && (!Object.hasOwn(header, 'typ') || header.typ === 'JWT'));
  require(object(keys) && Array.isArray(keys.keys) && keys.keys.length <= 32);
  const candidates = keys.keys.filter(key => object(key) && key.kid === header.kid);
  require(candidates.length === 1);
  const key = candidates[0];
  require(key.kty === 'RSA' && (key.use === undefined || key.use === 'sig')
    && (key.alg === undefined || key.alg === 'RS256') && (key.key_ops === undefined
      || Array.isArray(key.key_ops) && key.key_ops.length === 1 && key.key_ops[0] === 'verify')
    && typeof key.n === 'string' && typeof key.e === 'string');
  const n = base64url(key.n, 512), e = base64url(key.e, 8);
  require(n.length >= 256 && n[0] >= 128 && e.toString('hex') === '010001');
  const pub = createPublicKey({ key: { kty: 'RSA', n: key.n, e: key.e }, format: 'jwk' });
  require(verify('RSA-SHA256', Buffer.from(h + '.' + p), pub, base64url(s, 512)));
  const c = json(base64url(p, 20 * 1024));
  require(object(c) && c.iss === issuer && (c.aud === client
    || Array.isArray(c.aud) && c.aud.length === 1 && c.aud[0] === client)
    && (!Object.hasOwn(c, 'azp') || c.azp === client) && Number.isSafeInteger(c.exp)
    && Number.isSafeInteger(c.iat) && c.iat > 0 && c.iat <= now + 30 && c.exp > now && c.exp > c.iat
    && c.exp - c.iat <= maxIdLifetime && (!Object.hasOwn(c, 'nbf') || Number.isSafeInteger(c.nbf) && c.nbf <= now)
    && opaque(c.nonce, 128) && constant(c.nonce, nonce) && typeof c.sub === 'string'
    && c.sub.length && c.sub.length <= 512 && !/\s|\p{C}/u.test(c.sub));
  return c.sub;
}

export function maskedGrant(reply, keys, { client, nonce }) {
  require(object(reply) && typeof reply.token_type === 'string' && reply.token_type.toLowerCase() === 'bearer'
    && typeof reply.access_token === 'string' && reply.access_token.length > 0 && reply.access_token.length < 32_768
    && typeof reply.scope === 'string' && reply.scope.length < 2048);
  validatedSubject(reply.id_token, keys, { client, nonce });
  const scopes = reply.scope.split(' ');
  require(scopes.length && scopes.every(scope => planScopes.includes(scope))
    && new Set(scopes).size === scopes.length && scopes.includes('openid'));
  // Do not retain even an account digest. Grant bits are evidence, never
  // authorization or proof that the workspace matches the owner's selection.
  return { issuerIdentityVerified: true, planGrantObserved: planScopes.every(scope => scopes.includes(scope)) };
}

export function clientFingerprint(client) {
  require(issuerClient(client));
  return createHash('sha256').update(client).digest('hex').slice(0, 20);
}

export async function runRegistrationProbe({ store, openOfficial, listen = createLoopbackReceiver,
  exchange = exchangeCode, readKeys = readProviderJwks }) {
  // This module owns the only production invocation; injected ports exist for
  // offline coverage only. The CLI forwards no port, path, URL or function.
  const handshake = { state: random(), nonce: random(), verifier: random() };
  let receiver, reply;
  const clock = Date.now();
  const fresh = () => Date.now() >= clock && Date.now() - clock < 5 * 60_000;
  try {
    const { host } = store.claim();
    receiver = await listen(handshake.state);
    require(fresh());
    await openOfficial(authorizationUrl(host, handshake));
    const result = await receiver.outcome;
    receiver.close();
    receiver = undefined;
    if (!fresh()) return { status: 'held' };
    if (result.kind === 'declined') {
      store.note('declined', { host });
      return { status: 'declined' };
    }
    if (result.kind !== 'code' || !issuerClient(result.client)) return { status: 'held' };
    // Retain only an issued, non-secret client ID in private state. It is
    // needed even when a code exchange response is missing. No automatically
    // started second authorization/exchange. Receipt precedes the HTTPS POST.
    store.beforeExchange({ host, client: result.client });
    require(fresh());
    reply = await exchange(result.code, handshake.verifier, result.client);
    const keys = await readKeys();
    require(fresh());
    const proof = maskedGrant(reply, keys, { client: result.client, nonce: handshake.nonce });
    store.note('observed', { host, client: result.client, ...proof });
    return { status: 'observed', issuerIdentityVerified: proof.issuerIdentityVerified, planGrantObserved: proof.planGrantObserved,
      clientFingerprint: clientFingerprint(result.client) };
  } catch { return { status: 'held' }; }
  finally {
    receiver?.close();
    if (object(reply)) {
      for (const key of ['access_token', 'id_token', 'refresh_token']) {
        if (Object.hasOwn(reply, key)) { try { reply[key] = undefined; } catch { /* Non-mutable test object. */ } }
      }
    }
    reply = undefined;
    handshake.state = handshake.nonce = handshake.verifier = undefined;
    // JavaScript cannot ensure erasure of immutable string copies.
  }
}
