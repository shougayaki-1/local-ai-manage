import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  authorizationEndpoint, authorizationUrl, callbackUri, classifyCallback, clientFingerprint,
  createLoopbackReceiver, isCleanRegistrationEnv, issuer, maskedGrant, planScopes, runRegistrationProbe, validatedSubject,
} from '../scripts/support/v2-siwc-registration-probe.mjs';

const client = 'oaiapp_known_fixture_61';
const subject = 'synthetic-user-account';
const state = 'fixtureSTATE';
const nonce = 'fixtureNONCE';
const host = 'urn:uuid:04e631d2-1f06-46fd-8e80-4fd23be55488';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const key = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-kid', use: 'sig', alg: 'RS256' };
const keys = { keys: [key] };
function token(nonceVal = nonce, change: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ iss: issuer, aud: client, sub: subject, nonce: nonceVal,
    iat: now, exp: now + 1000, ...change })).toString('base64url');
  const signed = h + '.' + p;
  return signed + '.' + sign('RSA-SHA256', Buffer.from(signed), privateKey).toString('base64url');
}
function reply(n = nonce) {
  return { id_token: token(n), token_type: 'Bearer', access_token: 'fake-access-never-print',
    refresh_token: 'fake-refresh-never-print', scope: [...planScopes].reverse().join(' ') };
}

test('authorization is fixed, bounded, uses fresh values and the precise S256 digest; no alternate scopes/URI', () => {
  const url = authorizationUrl(host, { state, nonce, verifier: 'fixtureVERIFIER' });
  assert.equal(url.origin + url.pathname, authorizationEndpoint);
  assert.equal(url.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.equal(url.searchParams.get('ext_agent_host_id'), host);
  assert.equal(url.searchParams.get('redirect_uri'), callbackUri);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('state'), state);
  assert.equal(url.searchParams.get('nonce'), nonce);
  assert.equal(url.searchParams.get('resource'), 'https://api.openai.com/v1');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update('fixtureVERIFIER').digest('base64url'));
  assert.deepEqual(url.searchParams.get('scope')?.split(' '), planScopes);
  assert.equal(url.searchParams.has('code_verifier'), false);
  assert.equal(url.searchParams.has('id_token_hint'), false);
  assert.equal(url.searchParams.has('login_hint'), false);
});

test('callback only recognizes exact path and matched state once from ordinary provider fields', () => {
  assert.deepEqual(classifyCallback('/auth/callback?state=' + state + '&code=FixtureCode&client_id=' + client +
    '&scope=openid', state), { kind: 'code', code: 'FixtureCode', client });
  assert.deepEqual(classifyCallback('/auth/callback?state=' + state + '&error=access_denied', state), { kind: 'declined' });
  for (const v of [
    '/auth/callback?state=x&code=FixtureCode&client_id=' + client,
    '/auth/callback?state=x&st%61te=' + state + '&code=FixtureCode&client_id=' + client,
    '/callback?state=' + state + '&code=FixtureCode&client_id=' + client,
    '/auth/callback%3Fstate=' + state + '&code=FixtureCode&client_id=' + client,
    '/auth/callback?state=' + state + '&code=FixtureCode&client_id=' + client + '#fragment',
    'http://127.0.0.1:49161/auth/callback?state=' + state,
  ]) assert.equal(classifyCallback(v, state).kind, 'ignore');
  assert.equal(classifyCallback('/auth/callback?state=' + state + '&code=FixtureCode&client_id=dynamic_agent_client', state).kind, 'uncertain');
  assert.equal(classifyCallback('/auth/callback?state=' + state + '&error=access_denied&code=FixtureCode', state).kind, 'uncertain');
});

test('authorization callback ignores extensions but requires exact issuer when supplied and unique known fields', () => {
  const base = '/auth/callback?state=' + state + '&code=FixtureCode&client_id=' + client;
  const provider = '&iss=' + encodeURIComponent(issuer);
  for (const extension of ['&unrecognized=opaque', provider, provider + '&unrecognized=ignored']) {
    assert.deepEqual(classifyCallback(base + extension, state), { kind: 'code', code: 'FixtureCode', client });
  }
  for (const invalid of ['&iss=', '&iss=http%3A%2F%2Fauth.openai.com', provider + '%2F',
    '&iss=https%3A%2F%2Fauth.openai.com.example.invalid', provider + provider, '&state=' + state,
    '&st%61te=' + state, '&code=DuplicateCode', '&client_id=' + client, '&scope=openid&scope=openid',
    '&error=access_denied&error=access_denied']) {
    assert.equal(classifyCallback(base + invalid + '&ignored=yes', state).kind, 'ignore');
  }
  const error = '/auth/callback?state=' + state + '&error=access_denied';
  assert.deepEqual(classifyCallback(error + provider + '&ignored=yes', state), { kind: 'declined' });
  assert.equal(classifyCallback(error + '&iss=https%3A%2F%2Fother.example.invalid', state).kind, 'ignore');
});

function loopRequest(port: number, path: string, options: { host?: string; method?: string } = {}) {
  return new Promise<{ status: number | undefined; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, agent: false, method: options.method || 'GET',
      headers: { host: options.host ?? '127.0.0.1:' + port } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('real HTTP receiver rejects hostname/method/state, scrubs the code URL on a fixed 303, and refuses repeats', async () => {
  const receiver = await createLoopbackReceiver(state, { port: 0, deadline: 5000 });
  const valid = '/auth/callback?state=' + state + '&code=NeverEchoMe&client_id=' + client;
  try {
    assert.equal((await loopRequest(receiver.port, valid, { host: 'localhost:' + receiver.port })).status, 404);
    assert.equal((await loopRequest(receiver.port, valid, { method: 'POST' })).status, 404);
    assert.equal((await loopRequest(receiver.port, valid.replace(state, 'wrong'))).status, 404);
    assert.equal((await loopRequest(receiver.port, valid + '&iss=http%3A%2F%2Fauth.openai.com')).status, 404);
    const first = await loopRequest(receiver.port, valid + '&iss=' + encodeURIComponent(issuer) + '&extra=NeverEchoMe');
    assert.equal(first.status, 303);
    assert.equal(first.headers.location, '/complete');
    assert.equal(first.headers['cache-control'], 'no-store');
    assert.equal(first.headers['referrer-policy'], 'no-referrer');
    assert(!first.body.includes('NeverEchoMe'));
    assert.equal((await loopRequest(receiver.port, valid)).status, 404);
    const end = await loopRequest(receiver.port, '/complete');
    assert.equal(end.status, 200);
    assert(!end.body.includes('NeverEchoMe'));
    assert.equal((await receiver.outcome).kind, 'code');
    assert.equal((await loopRequest(receiver.port, '/complete')).status, 404);
  } finally { receiver.close(); }
});

test('real HTTP receiver expires without callback or login; fixed port collision does not change ports', async () => {
  const receiver = await createLoopbackReceiver(state, { port: 0, deadline: 120 });
  try {
    await assert.rejects(createLoopbackReceiver(state, { port: receiver.port }));
    assert.deepEqual(await receiver.outcome, { kind: 'uncertain' });
  } finally { receiver.close(); }
});

test('real RSA validation rejects wrong algorithm, key, duplicate kid, signature, issuer, audience, nonce and expiry', () => {
  assert.equal(validatedSubject(token(), keys, { client, nonce }), subject);
  for (const [change, header] of [
    [{ iss: 'https://invalid.invalid' }, {}], [{ aud: 'oaiapp_another' }, {}],
    [{ aud: [client, 'oaiapp_another'] }, {}], [{ azp: 'oaiapp_another' }, {}],
    [{ nonce: 'different' }, {}], [{ exp: 1 }, {}],
    [{ nbf: Math.floor(Date.now() / 1000) + 1000 }, {}], [{ sub: '' }, {}],
    [{ iat: Math.floor(Date.now() / 1000) + 400 }, {}],
    [{}, { alg: 'none' }], [{}, { alg: 'HS256' }], [{}, { kid: 'unlisted' }],
    [{}, { jku: 'https://invalid.invalid/keys' }], [{}, { crit: ['custom'] }],
  ] as const) assert.throws(() => validatedSubject(token(nonce, change, header), keys, { client, nonce }));
  assert.throws(() => validatedSubject(token(), { keys: [key, key] }, { client, nonce }));
  assert.throws(() => validatedSubject(token(), { keys: [ { ...key, use: 'enc' } ] }, { client, nonce }));
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
  assert.throws(() => validatedSubject(token(), { keys: [{ ...other, kid: key.kid }] }, { client, nonce }));
});

test('scope evidence distinguishes signed identity from plan grant; outputs no token or subject', () => {
  assert.deepEqual(maskedGrant(reply(), keys, { client, nonce }), { issuerIdentityVerified: true, planGrantObserved: true });
  const narrowed = { ...reply(), scope: 'openid profile email' };
  assert.deepEqual(maskedGrant(narrowed, keys, { client, nonce }), { issuerIdentityVerified: true, planGrantObserved: false });
  for (const scope of ['', 'openid openid', 'openid unapproved', 'openid\tprofile']) {
    assert.throws(() => maskedGrant({ ...reply(), scope }, keys, { client, nonce }));
  }
});

test('successful control flow claims before browser and exchange, and drops tokens/subject after one exchange', async () => {
  const order: string[] = [];
  let browserUrl!: URL;
  let returned: ReturnType<typeof reply> | undefined;
  const result = await runRegistrationProbe({
    store: {
      claim() { order.push('claim'); return { host }; },
      beforeExchange(facts: { host: string; client: string }) {
        assert.deepEqual(facts, { host, client });
        order.push('exchange-claim');
      },
      note(stage: string, facts: unknown) {
        assert.equal(stage, 'observed');
        assert.deepEqual(facts, { host, client, issuerIdentityVerified: true, planGrantObserved: true });
        order.push('masked-note');
      },
    },
    openOfficial: async (url: URL) => { order.push('browser'); browserUrl = url; },
    listen: async () => {
      order.push('listen');
      return { outcome: Promise.resolve({ kind: 'code' as const, client, code: 'fixtureCode' }), close() { order.push('close'); } };
    },
    exchange: async (code: string, proof: string, issued: string) => {
      order.push('exchange');
      assert.deepEqual([code, issued], ['fixtureCode', client]);
      assert.equal(createHash('sha256').update(proof).digest('base64url'), browserUrl.searchParams.get('code_challenge'));
      return returned = reply(browserUrl.searchParams.get('nonce')!);
    },
    readKeys: async () => { order.push('read-keys'); return keys; },
  });
  assert.deepEqual(order, ['claim', 'listen', 'browser', 'close', 'exchange-claim', 'exchange', 'read-keys', 'masked-note']);
  assert.deepEqual(result, { status: 'observed', issuerIdentityVerified: true, planGrantObserved: true, clientFingerprint: clientFingerprint(client) });
  assert.equal(returned?.id_token, undefined);
  assert.equal(returned?.access_token, undefined);
  assert.equal(returned?.refresh_token, undefined);
  assert(!JSON.stringify(result).includes(subject));
});

test('held/declined/locked/failure paths make zero duplicate exchanges and no automatic retry', async () => {
  for (const mode of ['existing-claim','listener-bind','uncertain','declined','no-exchange-marker','response-lost','bad-signature'] as const) {
    let calls = 0, browser = 0, notes = 0;
    let url!: URL;
    const result = await runRegistrationProbe({
      store: {
        claim() { if (mode === 'existing-claim') throw Error('Fixture already claimed'); return { host }; },
        beforeExchange() { if (mode === 'no-exchange-marker') throw Error('Cannot persist fixture'); },
        note(stage: string) { assert.equal(stage, 'declined'); notes++; },
      },
      openOfficial: async (value: URL) => { browser++; url = value; },
      listen: async () => {
        if (mode === 'listener-bind') throw Error('Fixture port busy');
        return { outcome: Promise.resolve(mode === 'declined' || mode === 'uncertain' ? { kind: mode as 'declined' | 'uncertain' }
          : { kind: 'code' as const, client, code: 'fixtureCode' }), close() {} };
      },
      exchange: async () => { calls++; if (mode === 'response-lost') throw Error('Fake network'); return reply(url.searchParams.get('nonce')!); },
      readKeys: async () => ({ keys: [] }),
    });
    assert.equal(result.status, mode === 'declined' ? 'declined' : 'held', mode);
    assert.equal(calls, mode === 'response-lost' || mode === 'bad-signature' ? 1 : 0, mode);
    assert.equal(browser, mode === 'existing-claim' || mode === 'listener-bind' ? 0 : 1, mode);
    assert.equal(notes, mode === 'declined' ? 1 : 0, mode);
  }
});

test('real CLI dry and noninteractive paths cannot reach registration; launcher has no external knobs', () => {
  const file = fileURLToPath(new URL('../scripts/v2-siwc-registration-probe.mjs', import.meta.url));
  const fixed = { PATH: '/usr/bin:/bin' };
  for (const [args, code] of [[[], 0], [['--check'], 0], [['--register-once'], 2],
    [['--register-once', '--port', '2000'], 2], [['--check', '--endpoint', 'test'], 2]] as const) {
    const r = spawnSync(process.execPath, [file, ...args], { env: fixed, encoding: 'utf8', input: 'REGISTER LOCAL AI MANAGE ONCE\n' });
    assert.equal(r.status, code);
    assert.equal(r.stderr, '');
    const report = JSON.parse(r.stdout);
    assert.equal(report.serviceReady, false);
    assert.equal(report.nativeIssue61Ready, false);
    if (!code) assert.deepEqual([report.status, report.networkRequests, report.browserOpened, report.filesystemTouched,
      report.macInteractivePrerequisite, report.cleanEnvironment], ['dry-check', 0, false, false, false, true]);
  }
  const unsafe = spawnSync(process.execPath, [file, '--check'],
    { env: { ...fixed, NODE_TLS_REJECT_UNAUTHORIZED: '0', HTTPS_PROXY: 'https://example.invalid' }, encoding: 'utf8' });
  assert.equal(JSON.parse(unsafe.stdout).cleanEnvironment, false);
  const program = readFileSync(file, 'utf8');
  assert(!program.includes('unlinkSync'));
  assert(!program.includes('rmSync'));
});

test('clean Mac startup permits only its numeric OS encoding variable; all preload/transport options are refused', () => {
  const clean = { PATH: '/usr/bin:/bin' };
  assert(isCleanRegistrationEnv(clean, [], 'darwin'));
  const cf = { ...clean, __CF_USER_TEXT_ENCODING: '0x1F5:0x1:0xE' };
  assert(isCleanRegistrationEnv(cf, [], 'darwin'));
  assert(!isCleanRegistrationEnv(cf, [], 'linux'));
  assert(!isCleanRegistrationEnv(cf, ['--inspect'], 'darwin'));
  for (const [name, value] of [['NODE_OPTIONS','--require=something'],['NODE_DEBUG','https'],
    ['HTTPS_PROXY','https://example.invalid'],['NODE_EXTRA_CA_CERTS','/tmp/ca'],
    ['HOME','/Users/another'],['SSL_CERT_DIR','/tmp/certs'],['__CF_USER_TEXT_ENCODING','not-hex'],
    ['__CF_USER_TEXT_ENCODING','0x123456789:0x1:0x1']]) {
    assert(!isCleanRegistrationEnv({ ...clean, [name!]: value }, [], 'darwin'), name);
  }
});
