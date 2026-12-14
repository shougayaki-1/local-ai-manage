// Closed fictional registration. This test-support module is not shipped by
// tsconfig.server. No real callback payloads, identity SDK, credential inputs,
// subprocesses, environment-supplied roots, providers, networking or refresh.
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdtempSync, mkdirSync,
  openSync, readSync, realpathSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { PilotLedger } from '../../src/v2/self-host/request-ledger.ts';

const parent = realpathSync('/tmp');
const plan = 'synthetic-siwc-registration-issue61-554ed330-20261214';
const exchangePlan = plan + ':exchange';
const owner = 'fixture-plus-61';
const workspace = 'fixture-workspace-61';
const issuer = 'fixture-identity-authority';
const host = 'fixture-isolated-host';
const client = 'fixture-issued-client';
const expectedGrants = Object.freeze(['basic-identity', 'local-plan-sharing']);
const syntheticEntry = Buffer.from(JSON.stringify({
  kind: 'synthetic-consent-proof-only',
  subject: owner, workspace, host, client,
  // An inert placeholder, not resembling a provider token or credential.
  record: 'fixture-opaque-placeholder-do-not-transfer',
}) + '\n');

type CallbackMode = 'approve' | 'deny' | 'wrong-state' | 'expired' | 'wrong-client'
  | 'wrong-host' | 'wrong-workspace' | 'no-plan-consent' | 'response-lost' | 'timeout';
type ExchangeMode = 'verified' | 'invalid-grant' | 'response-lost' | 'wrong-account'
  | 'wrong-workspace' | 'wrong-client' | 'wrong-issuer' | 'wrong-audience' | 'wrong-nonce'
  | 'expired' | 'bad-signature' | 'missing-grant' | 'unexpected-grant';
type Peer = Readonly<Record<never, never>>;
type Count = Readonly<{ callbacks: number; exchanges: number }>;
const peers = new WeakMap<Peer, { callback: CallbackMode; exchange: ExchangeMode; callbacks: number; exchanges: number }>();
export function createSyntheticConsentPeer(options: { callback?: CallbackMode; exchange?: ExchangeMode } = {}): Peer {
  const peer = Object.freeze({});
  peers.set(peer, { callback: options.callback ?? 'approve', exchange: options.exchange ?? 'verified', callbacks: 0, exchanges: 0 });
  return peer;
}
export function syntheticConsentCounters(peer: Peer): Count {
  const p = peers.get(peer);
  return Object.freeze({ callbacks: p?.callbacks ?? 0, exchanges: p?.exchanges ?? 0 });
}

function check(value: unknown, reason: string) {
  if (!value) throw Error(reason);
}
function tempRoot() {
  const st = lstatSync(parent);
  // macOS/Linux shared sticky temp, or this cloud's user-owned private temp.
  check(st.isDirectory() && ((st.uid === 0 && (st.mode & 0o1000) !== 0)
    || (st.uid === process.getuid?.() && (st.mode & 0o022) === 0)), 'synthetic_temp');
}
function directory(path: string) {
  const st = lstatSync(path, { bigint: true });
  check(st.isDirectory() && process.getuid?.() === Number(st.uid)
    && (st.mode & 0o7777n) === 0o700n && realpathSync(path) === path, 'synthetic_dir');
  return st;
}
function boundDirectory(path: string) {
  tempRoot();
  check(dirname(path) === parent && /^lam61-siwc-receipt-[A-Za-z0-9]{6}$/.test(basename(path)), 'synthetic_dir');
  return directory(path);
}
function sameDirectory(a: ReturnType<typeof directory>, b: ReturnType<typeof directory>) {
  return a.ino === b.ino && a.dev === b.dev;
}
function privateFile(st: ReturnType<typeof directory>) {
  return st.isFile() && st.uid === BigInt(process.getuid!()) && st.nlink === 1n && (st.mode & 0o7777n) === 0o600n;
}
const proofName = 'owner-receipt.json';
const storageName = 'synthetic-owner-store';
function locate(root: string) {
  const identity = boundDirectory(root);
  return { identity, path: join(root, 'intent.sqlite'), exchangePath: join(root, 'exchange.sqlite'),
    generation: 'synthetic-consent:' + basename(root) };
}

type Handshake = Readonly<{ nonce: string; state: string; deadline: number }>;
function callback(peer: Peer, expected: Handshake) {
  const p = peers.get(peer);
  if (!p) return null;
  p.callbacks++;
  const mode = p.callback;
  if (!['approve','deny','wrong-state','expired','wrong-client','wrong-host','wrong-workspace','no-plan-consent'].includes(mode)) return null;
  return {
    disposition: mode === 'deny' ? 'denied' : 'accepted',
    state: mode === 'wrong-state' ? 'fixture-mismatched-state' : expected.state,
    until: mode === 'expired' ? 0 : expected.deadline,
    host: mode === 'wrong-host' ? 'fixture-mismatched-host' : host,
    client: mode === 'wrong-client' ? 'fixture-not-issued' : client,
    workspace: mode === 'wrong-workspace' ? 'fixture-mismatched-workspace' : workspace,
    planConsent: mode !== 'no-plan-consent',
  };
}
function exchange(peer: Peer, expected: Handshake) {
  const p = peers.get(peer);
  if (!p) return null;
  p.exchanges++;
  const mode = p.exchange;
  if (!['verified','invalid-grant','response-lost','wrong-account','wrong-workspace','wrong-client',
    'wrong-issuer','wrong-audience','wrong-nonce','expired','bad-signature','missing-grant','unexpected-grant'].includes(mode)
    || mode === 'invalid-grant' || mode === 'response-lost') return null;
  return {
    signature: mode !== 'bad-signature' ? 'synthetic-validated' : 'synthetic-rejected',
    issuer: mode === 'wrong-issuer' ? 'fixture-wrong-issuer' : issuer,
    audience: mode === 'wrong-audience' ? 'fixture-wrong-audience' : client,
    client: mode === 'wrong-client' ? 'fixture-other-client' : client,
    subject: mode === 'wrong-account' ? 'fixture-other-account' : owner,
    workspace: mode === 'wrong-workspace' ? 'fixture-other-workspace' : workspace,
    nonce: mode === 'wrong-nonce' ? 'fixture-wrong-nonce' : expected.nonce,
    until: mode === 'expired' ? 0 : expected.deadline,
    grants: mode === 'missing-grant' ? ['basic-identity']
      : mode === 'unexpected-grant' ? [...expectedGrants, 'not-requested'] : expectedGrants,
  };
}

function publishProof(root: string, rootId: ReturnType<typeof directory>, storeId: ReturnType<typeof directory>) {
  const folder = join(root, storageName);
  const checkPaths = () => check(sameDirectory(boundDirectory(root), rootId)
    && sameDirectory(directory(folder), storeId), 'synthetic_rebound');
  checkPaths();
  const tmp = join(folder, '.pending-' + randomUUID());
  const dest = join(folder, proofName);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const created = fstatSync(fd, { bigint: true });
  try {
    check(privateFile(created), 'synthetic_file_mode');
    writeFileSync(fd, syntheticEntry);
    fsyncSync(fd);
    const written = fstatSync(fd, { bigint: true });
    const staged = lstatSync(tmp, { bigint: true });
    check(privateFile(staged) && sameDirectory(written, staged), 'synthetic_stage_drift');
    checkPaths();
    // Atomic create-only publication; never overwrite or follow a recipient.
    // A crash with two hardlinks fails closed on read rather than auto-repair.
    linkSync(tmp, dest);
    unlinkSync(tmp);
    checkPaths();
    const final = lstatSync(dest, { bigint: true });
    check(privateFile(final) && sameDirectory(written, final) && final.size === BigInt(syntheticEntry.length),
      'synthetic_final_drift');
    const dirFd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      check(sameDirectory(fstatSync(dirFd, { bigint: true }), storeId), 'synthetic_directory_drift');
      fsyncSync(dirFd);
    } finally { closeSync(dirFd); }
  } finally {
    closeSync(fd);
    // Only clean our own temp inode in the verified storage directory.
    try {
      checkPaths();
      check(sameDirectory(lstatSync(tmp, { bigint: true }), created), 'synthetic_replaced_stage');
      unlinkSync(tmp);
    } catch { /* Missing or rebound: hold. */ }
  }
}

function proofPresent(root: string) {
  const folder = join(root, storageName);
  const path = join(folder, proofName);
  const storeId = directory(folder);
  const st = lstatSync(path, { bigint: true });
  check(privateFile(st) && st.size === BigInt(syntheticEntry.length), 'synthetic_proof');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    check(privateFile(before) && sameDirectory(st, before) && before.size === st.size && before.ctimeNs === st.ctimeNs,
      'synthetic_proof');
    const bytes = Buffer.alloc(syntheticEntry.length);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      check(n > 0, 'synthetic_proof');
      offset += n;
    }
    const after = fstatSync(fd, { bigint: true });
    check(privateFile(after) && after.ctimeNs === before.ctimeNs && bytes.equals(syntheticEntry)
      && sameDirectory(storeId, directory(folder)), 'synthetic_proof');
    return true;
  } finally { closeSync(fd); }
}

export function inspectSyntheticConsentSession(root: string) {
  const { path, exchangePath, generation } = locate(root);
  const ledger = new PilotLedger(path, plan, generation, 'inspect');
  let exchangeLedger: PilotLedger | undefined;
  try {
    const x = ledger.view();
    let exchangeClaimed: boolean | 'unknown' = 'unknown';
    let fixtureReceiptValidated = false;
    try {
      exchangeLedger = new PilotLedger(exchangePath, exchangePlan, generation, 'inspect');
      const y = exchangeLedger.view();
      exchangeClaimed = y.phase !== 'empty';
      if (x.phase === 'dispatched' && y.phase === 'dispatched' && x.request === y.request) {
        fixtureReceiptValidated = proofPresent(root);
      }
    } catch { /* Reject tampered or missing storage; never recreate. */ }
    const unclaimed = x.phase === 'empty' && exchangeClaimed === false;
    return Object.freeze({
      state: unclaimed ? 'unclaimed' : fixtureReceiptValidated ? 'verified-synthetic-receipt' : 'held',
      consumed: !unclaimed, exchangeClaimed, fixtureReceiptValidated,
      registrationReady: false, inferenceReady: false,
    });
  } finally {
    exchangeLedger?.close();
    ledger.close();
  }
}

const result = (status: 'denied' | 'held' | 'verified-synthetic-receipt' | 'already-consumed') =>
  Object.freeze({ status, syntheticOnly: true, registrationReady: false, inferenceReady: false });

export function createSyntheticConsentSession() {
  tempRoot();
  check(Number(process.getuid?.()) > 0, 'synthetic_uid');
  const root = mkdtempSync(join(parent, 'lam61-siwc-receipt-'));
  const { path, exchangePath, generation, identity } = locate(root);
  const store = join(root, storageName);
  mkdirSync(store, { mode: 0o700 });
  const storeId = directory(store);
  const ledger = new PilotLedger(path, plan, generation, 'create');
  let exchangeLedger: PilotLedger;
  try { exchangeLedger = new PilotLedger(exchangePath, exchangePlan, generation, 'create'); }
  catch (error) { ledger.close(); throw error; }
  return Object.freeze({
    directory: root,
    async register(peer: Peer) {
      if (ledger.view().phase !== 'empty') return result('already-consumed');
      if (!peers.has(peer)) return result('denied');
      check(sameDirectory(boundDirectory(root), identity), 'synthetic_rebound');
      const id = randomUUID();
      ledger.claim(id, () => { /* Prove intent is durable before showing the fake callback. */ });
      const started = Date.now();
      const handshake = { state: randomUUID(), nonce: randomUUID(), deadline: started + 3_000 };
      const fresh = (until: number) => until === handshake.deadline && Date.now() >= started && Date.now() < until;
      let status: 'denied' | 'held' | 'verified-synthetic-receipt' = 'held';
      let exchangeClaimed = false;
      try {
        const receipt = callback(peer, handshake);
        // Registration itself could already have created an external record.
        // Incomplete or unbound callbacks are held without any exchange.
        if (receipt && receipt.state === handshake.state && fresh(receipt.until)
          && receipt.host === host && receipt.client === client && receipt.workspace === workspace) {
          if (receipt.disposition !== 'accepted' || !receipt.planConsent) {
            status = 'denied';
          } else {
            exchangeLedger.claim(id, () => {
              check(fresh(handshake.deadline) && sameDirectory(boundDirectory(root), identity), 'synthetic_exchange_scope');
            });
            exchangeClaimed = true;
            if (!fresh(handshake.deadline)) throw Error('synthetic_exchange_expired');
            // This microtask boundary mimics receiving data, not an OAuth request.
            const evidence = await Promise.resolve(exchange(peer, handshake));
            if (evidence && evidence.signature === 'synthetic-validated' && fresh(evidence.until)
              && evidence.issuer === issuer && evidence.audience === receipt.client
              && evidence.client === receipt.client && evidence.subject === owner && evidence.workspace === workspace
              && evidence.nonce === handshake.nonce && evidence.grants.length === expectedGrants.length
              && expectedGrants.every((grant, i) => evidence.grants[i] === grant)) {
              publishProof(root, identity, storeId);
              status = 'verified-synthetic-receipt';
            }
          }
        }
      } catch { /* Fail closed; intent remains consumed after claim. */ }
      try {
        const terminal = status === 'verified-synthetic-receipt' ? 'dispatched' : 'held';
        if (exchangeClaimed) exchangeLedger.finish(id, terminal);
        ledger.finish(id, terminal);
      } catch { return result('held'); }
      return result(status);
    },
    close() { exchangeLedger.close(); ledger.close(); },
  });
}
