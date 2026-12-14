// Offline public discovery check only. No network, filesystem APIs, executable,
// listener, credential, approval application, or native runtime integration.
import { createHash } from 'node:crypto';

const maximumBytes = 16 * 1024;
const auth = 'https://auth.openai.com';
const exactEndpoints = {
  issuer: auth,
  authorization_endpoint: auth + '/api/accounts/authorize',
  token_endpoint: auth + '/api/accounts/oauth/token',
  jwks_uri: auth + '/.well-known/jwks.json',
};
const optionalEndpoints = {
  revocation_endpoint: auth + '/api/accounts/oauth/revoke',
  userinfo_endpoint: auth + '/api/accounts/oauth/userinfo',
};
const identityScopes = Object.freeze(['openid', 'profile', 'email']);
const documentedPlanScopes = Object.freeze(['offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct']);
const requiredCapabilities = {
  scopes_supported: [...identityScopes, 'offline_access'],
  code_challenge_methods_supported: ['S256'],
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code'],
  subject_types_supported: ['public'],
  id_token_signing_alg_values_supported: ['RS256'],
  token_endpoint_auth_methods_supported: ['none'],
};
const optionalCapabilities = ['claims_supported', 'revocation_endpoint_auth_methods_supported'];
const optionalFlags = ['request_uri_parameter_supported', 'request_parameter_supported'];
const keys = new Set([...Object.keys(exactEndpoints), ...Object.keys(optionalEndpoints),
  ...Object.keys(requiredCapabilities), ...optionalCapabilities, ...optionalFlags]);
const callback = 'http://127.0.0.1:49161/auth/callback';

class DescriptorFailure extends Error {}
const verify = (fact, reason) => { if (!fact) throw new DescriptorFailure(reason); };

function validList(value, expected = []) {
  return Array.isArray(value) && value.length > 0 && value.length <= 128
    && value.every(x => typeof x === 'string' && /^[A-Za-z0-9._:/~-]{1,100}$/.test(x))
    && new Set(value).size === value.length && expected.every(x => value.includes(x));
}

function validate(bytes) {
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const descriptor = JSON.parse(raw);
  verify(descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor), 'descriptor_shape');
  // JSON.parse alone silently accepts duplicated names. Tokenize only after a
  // successful parse; string tokens consume internal escaped quotes and colons.
  const tokens = raw.match(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\]:,]/gu) ?? [];
  const names = new Set();
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i + 1] !== ':') continue;
    const name = JSON.parse(tokens[i]);
    verify(typeof name === 'string' && !names.has(name), 'duplicate_field');
    names.add(name);
  }
  verify(Object.keys(descriptor).every(k => keys.has(k)), 'descriptor_fields');
  // Compare exact strings, not URL-normalized equivalents. Reject rewrites,
  // userinfo, encoded path segments, fragments, query, and non-default ports.
  for (const [name, value] of Object.entries(exactEndpoints)) {
    verify(descriptor[name] === value, 'endpoint_mismatch');
  }
  for (const [name, value] of Object.entries(optionalEndpoints)) {
    verify(!Object.hasOwn(descriptor, name) || descriptor[name] === value, 'endpoint_mismatch');
  }
  for (const [name, value] of Object.entries(requiredCapabilities)) {
    verify(validList(descriptor[name], value), 'capability_missing_or_invalid');
  }
  for (const name of optionalCapabilities) {
    verify(!Object.hasOwn(descriptor, name) || validList(descriptor[name]), 'capability_missing_or_invalid');
  }
  for (const name of optionalFlags) {
    verify(!Object.hasOwn(descriptor, name) || typeof descriptor[name] === 'boolean', 'capability_missing_or_invalid');
  }
}

async function readPublicStdin() {
  verify(!process.stdin.isTTY, 'public_descriptor_required');
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    verify(total <= maximumBytes, 'descriptor_too_large');
    chunks.push(chunk);
  }
  verify(total > 0, 'public_descriptor_required');
  return Buffer.concat(chunks, total);
}

function manifest(hash) {
  return {
    schemaVersion: 1,
    scope: 'local-ai-manage-v2-issue-61',
    issueBinding: {
      issue: 61,
      issueId: '6993028933',
      digest: 'sha256:5ed58d3996054808d3ee5f9159481da43f2b8adbe93cc29e0af3db3a1e15d7c4',
      repository: 'shougayaki-1/local-ai-manage',
      head: '554ed33058dd7a96898e77c086988cbf362c513e',
    },
    publicDescriptor: {
      result: 'STATIC-MATCH',
      sha256: hash,
      fetchPerformed: false,
      vendorProvenanceAndFreshnessVerified: false,
    },
    nextApprovalProposal: {
      permission: 'NOT-GRANTED',
      purpose: 'registration-and-explicit-consent-only-no-usage',
      environment: 'dedicated-macos-loopback-only',
      ownerAccount: 'same-personal-plus-account-and-workspace-no-switch',
      appLabel: 'Local AI Manage',
      registrationEntrypoint: 'dynamic_agent_client',
      stableHostAndIssuedClientBindingRequired: true,
      redirectUri: callback,
      callbackAvailability: 'NOT-CHECKED',
      maxAttempts: 1,
      timeoutMinutes: 5,
      grantType: 'authorization_code',
      responseType: 'code',
      responseMode: 'query',
      pkce: 'S256',
      freshStateAndNonceRequired: true,
      checkIssuedClientIdAndSignedIdentityBeforeRetaining: true,
      requestedIdentityScopes: identityScopes,
      documentedPlanScopeRequest: documentedPlanScopes,
      requestedScopesAreNotGrants: true,
      requireExplicitPlanUseConsent: true,
      onDeclinedOrMissingPlanScopes: 'stop-no-reconsent-or-fallback',
      resource: 'https://api.openai.com/v1',
      sideEffectsIfSeparatelyApproved: [
        'open-official-consent-in-system-browser',
        'possible-provider-registration-account-link-and-plan-use-grant',
        'one-exchange-then-validate-signed-identity-and-returned-scopes',
        'possible-protected-isolated-local-credential-record',
        'stop-before-all-model-requests',
      ],
      allowedInferenceCalls: 0,
      allowedModelListCalls: 0,
      allowedRefreshCalls: 0,
      allowedExtraSpendYen: 0,
      noAutomaticRetry: true,
      noExistingAccountOrCredentialChanges: true,
      postProbe: 'hold-for-separate-approval',
    },
    independentUnconfirmed: [
      'app-eligibility-and-approved-local-registration-route',
      'owner-account-workspace-and-consent',
      'reviewed-dedicated-registration-entrypoint-and-credential-storage',
      'application-cap-and-provider-credit-control',
      'plan-use-scopes-and-entitlement',
    ],
    registrationReady: false,
    inferenceReady: false,
    nativeIssue61Ready: false,
  };
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  process.stdout.write('Usage: node scripts/v2-siwc-prelogin.mjs < public-openid-configuration.json\n'
    + 'Public OpenID discovery only; never pass credentials or invoke registration.\n');
} else {
  try {
    verify(args.length === 0, 'unexpected_arguments');
    const bytes = await readPublicStdin();
    validate(bytes);
    process.stdout.write(JSON.stringify(manifest(createHash('sha256').update(bytes).digest('hex')), null, 2) + '\n');
    // Never use a successful static check as permission to start OAuth.
    process.exitCode = 3;
  } catch (error) {
    // Never emit input names, values, exception text, paths, or credentials.
    const reason = error instanceof DescriptorFailure ? error.message : 'unreadable_or_invalid_json';
    process.stdout.write(JSON.stringify({
      schemaVersion: 1, publicDescriptor: { result: 'BLOCKED', reason },
      registrationReady: false, inferenceReady: false, nativeIssue61Ready: false,
    }, null, 2) + '\n');
    process.exitCode = 2;
  }
}
