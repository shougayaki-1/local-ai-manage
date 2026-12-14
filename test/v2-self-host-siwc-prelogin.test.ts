import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('../scripts/v2-siwc-prelogin.mjs', import.meta.url));
const issuer = 'https://auth.openai.com';
const fixture = {
  issuer,
  authorization_endpoint: issuer + '/api/accounts/authorize',
  token_endpoint: issuer + '/api/accounts/oauth/token',
  jwks_uri: issuer + '/.well-known/jwks.json',
  revocation_endpoint: issuer + '/api/accounts/oauth/revoke',
  userinfo_endpoint: issuer + '/api/accounts/oauth/userinfo',
  scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
  claims_supported: ['sub', 'email'],
  response_types_supported: ['code'],
  code_challenge_methods_supported: ['S256'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  subject_types_supported: ['public'],
  id_token_signing_alg_values_supported: ['RS256'],
  token_endpoint_auth_methods_supported: ['client_secret_basic', 'none'],
  revocation_endpoint_auth_methods_supported: ['none'],
  request_parameter_supported: false,
  request_uri_parameter_supported: false,
};

function invoke(input: string | Buffer, args: string[] = []) {
  const result = spawnSync(process.execPath, [script, ...args],
    { input, encoding: 'utf8', cwd: '/', timeout: 5_000, env: {} });
  assert.equal(result.stderr, '');
  assert.equal(result.signal, null);
  assert.equal(result.error, undefined);
  assert(!result.stdout.includes('PRIVATE_DO_NOT_PRINT'));
  const report = JSON.parse(result.stdout);
  assert.equal(report.registrationReady, false);
  assert.equal(report.inferenceReady, false);
  assert.equal(report.nativeIssue61Ready, false);
  return { status: result.status, report };
}

function fails(payload: string | Buffer, reason: string, args?: string[]) {
  const { status, report } = invoke(payload, args);
  assert.equal(status, 2);
  assert.deepEqual(report.publicDescriptor, { result: 'BLOCKED', reason });
  assert.equal(report.nextApprovalProposal, undefined);
}

test('exact public fields produce only a static statement and a one-time approval proposal', () => {
  const input = JSON.stringify(fixture);
  const { status, report } = invoke(input);
  assert.equal(status, 3);
  assert.deepEqual(report.publicDescriptor, {
    result: 'STATIC-MATCH', sha256: createHash('sha256').update(input).digest('hex'),
    fetchPerformed: false, vendorProvenanceAndFreshnessVerified: false,
  });
  assert.equal(report.issueBinding.issue, 61);
  const plan = report.nextApprovalProposal;
  assert.equal(plan.permission, 'NOT-GRANTED');
  assert.equal(plan.environment, 'dedicated-macos-loopback-only');
  assert.equal(plan.registrationEntrypoint, 'dynamic_agent_client');
  assert.equal(plan.maxAttempts, 1);
  assert.equal(plan.callbackAvailability, 'NOT-CHECKED');
  assert.deepEqual([plan.allowedModelListCalls, plan.allowedInferenceCalls, plan.allowedRefreshCalls,
    plan.allowedExtraSpendYen], [0, 0, 0, 0]);
  assert.equal(plan.noAutomaticRetry, true);
  assert.equal(plan.noExistingAccountOrCredentialChanges, true);
  assert.equal(plan.postProbe, 'hold-for-separate-approval');
  assert.equal(plan.redirectUri, 'http://127.0.0.1:49161/auth/callback');
  const redirect = new URL(plan.redirectUri);
  assert.deepEqual([redirect.protocol, redirect.hostname, redirect.pathname, redirect.search, redirect.hash],
    ['http:', '127.0.0.1', '/auth/callback', '', '']);
  assert.equal(plan.requireExplicitPlanUseConsent, true);
  assert.equal(plan.onDeclinedOrMissingPlanScopes, 'stop-no-reconsent-or-fallback');
  assert.equal(plan.pkce, 'S256');
  assert.deepEqual(plan.requestedIdentityScopes, ['openid', 'profile', 'email']);
  assert.deepEqual(plan.documentedPlanScopeRequest, ['offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']);
  assert.equal(plan.requestedScopesAreNotGrants, true);
  assert(!JSON.stringify(report).includes('authorize?'));
  assert(!JSON.stringify(report).includes('code_verifier='));
});

test('endpoints use exact official HTTPS spellings and optional endpoint drift blocks as well', () => {
  for (const delta of [
    { issuer: issuer + '/' }, { issuer: 'https://auth.openai.com.evil.invalid' },
    { authorization_endpoint: 'http://auth.openai.com/api/accounts/authorize' },
    { token_endpoint: issuer + ':443/api/accounts/oauth/token' },
    { token_endpoint: issuer + '/api/accounts/oauth/token#ignore' },
    { jwks_uri: issuer + '/.well-known/%6Awks.json' },
    { revocation_endpoint: issuer + '/api/accounts/oauth/revoke?next=other' },
    { userinfo_endpoint: 'https://auth.openai.com@evil.invalid/PRIVATE_DO_NOT_PRINT' },
  ]) {
    fails(JSON.stringify({ ...fixture, ...delta }), 'endpoint_mismatch');
  }
});

test('required capabilities must actually be advertised; missing privileged grants are not misread', () => {
  for (const delta of [
    { scopes_supported: ['openid', 'profile'] },
    { scopes_supported: ['openid', 'profile', 'email', 'offline_access', 'openid'] },
    { grant_types_supported: ['refresh_token'] },
    { code_challenge_methods_supported: ['plain'] },
    { code_challenge_methods_supported: undefined },
    { code_challenge_methods_supported: 'S256' },
    { response_types_supported: ['token'] },
    { response_modes_supported: ['fragment'] },
    { id_token_signing_alg_values_supported: ['none'] },
    { token_endpoint_auth_methods_supported: ['client_secret_post'] },
    { subject_types_supported: ['pairwise'] },
    { claims_supported: [{ unexpected: true }] },
    { request_parameter_supported: 1 },
  ]) {
    fails(JSON.stringify({ ...fixture, ...delta }), 'capability_missing_or_invalid');
  }
});

test('unknown fields, duplicate including escaped names and file-like or auth arguments are refused', () => {
  const normal = JSON.stringify(fixture);
  fails(normal.slice(0, -1) + ',"iss\\u0075er":"' + issuer + '"}', 'duplicate_field');
  fails(normal.slice(0, -1) + ',"authorization_endpoint":"https://evil.invalid/"}', 'duplicate_field');
  for (const key of ['token', 'client_secret', 'access_token', 'redirect_uri', '__proto__']) {
    fails(normal.slice(0, -1) + ',' + JSON.stringify(key) + ':"PRIVATE_DO_NOT_PRINT"}', 'descriptor_fields');
  }
  fails(normal, 'unexpected_arguments', ['--input', 'PRIVATE_DO_NOT_PRINT.json']);
  fails(normal, 'unexpected_arguments', ['--authorize']);
});

test('stdin is UTF-8 JSON only, bounded, and invalid values are not echoed', () => {
  fails('', 'public_descriptor_required');
  fails(' ', 'unreadable_or_invalid_json');
  fails('[]', 'descriptor_shape');
  fails('null', 'descriptor_shape');
  fails('PRIVATE_DO_NOT_PRINT', 'unreadable_or_invalid_json');
  fails(Buffer.from([0xc3, 0x28]), 'unreadable_or_invalid_json');
  fails('\ufeff' + JSON.stringify(fixture), 'unreadable_or_invalid_json');
  fails(' '.repeat(16 * 1024 + 1), 'descriptor_too_large');
});

test('help is informational and cannot run the plan', () => {
  const result = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /Public OpenID discovery only/);
  assert(!result.stdout.includes('https://'));
});
