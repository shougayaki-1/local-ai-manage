import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as deadline } from 'node:timers/promises';
import {
  createSyntheticConsentPeer, createSyntheticConsentSession,
  inspectSyntheticConsentSession, syntheticConsentCounters,
} from './support/siwc-consent-fixture.ts';

const folder = 'synthetic-owner-store', name = 'owner-receipt.json';
function fixture(t: TestContext) {
  const run = createSyntheticConsentSession();
  t.after(() => {
    run.close();
    rmSync(run.directory, { recursive: true, force: true });
  });
  return { run, path: join(run.directory, folder, name) };
}
function ledger(directory: string, file: 'intent.sqlite' | 'exchange.sqlite') {
  const db = new DatabaseSync(join(directory, file), { readOnly: true });
  try { return db.prepare('SELECT phase, request FROM pilot_request WHERE id=1').get(); }
  finally { db.close(); }
}
function held(directory: string, exchangeClaimed: boolean | 'unknown') {
  assert.deepEqual(inspectSyntheticConsentSession(directory), {
    state: 'held', consumed: true, exchangeClaimed, fixtureReceiptValidated: false,
    registrationReady: false, inferenceReady: false,
  });
}

test('exact confirmation verifies a private owner-only fixture receipt; no secret-like values appear in the result', async t => {
  const { run, path } = fixture(t);
  const p = createSyntheticConsentPeer();
  assert.equal(inspectSyntheticConsentSession(run.directory).state, 'unclaimed');
  assert.equal((await run.register(p)).status, 'verified-synthetic-receipt');
  assert.deepEqual(syntheticConsentCounters(p), { callbacks: 1, exchanges: 1 });
  const root = lstatSync(run.directory);
  const store = lstatSync(join(run.directory, folder));
  const receipt = lstatSync(path);
  assert(root.isDirectory() && store.isDirectory() && receipt.isFile());
  assert.deepEqual([root.mode & 0o7777, store.mode & 0o7777, receipt.mode & 0o7777], [0o700, 0o700, 0o600]);
  assert.equal(receipt.uid, process.getuid?.());
  assert.equal(receipt.nlink, 1);
  assert.deepEqual(readdirSync(join(run.directory, folder)), [name]);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).kind, 'synthetic-consent-proof-only');
  const a = ledger(run.directory, 'intent.sqlite'), b = ledger(run.directory, 'exchange.sqlite');
  assert(a && b && a.request && a.request === b.request && a.phase === 'dispatched' && b.phase === 'dispatched');
  const prior = readFileSync(path);
  const checked = inspectSyntheticConsentSession(run.directory);
  assert(checked.fixtureReceiptValidated);
  assert.equal(checked.registrationReady, false);
  assert.equal(checked.inferenceReady, false);
  assert(!JSON.stringify(checked).includes('fixture-opaque'));
  assert(readFileSync(path).equals(prior));
});

test('known decline stops before exchange; unknown callback can have registered, so keep consumed and held', async t => {
  for (const callback of ['deny', 'no-plan-consent', 'wrong-state', 'expired', 'wrong-client',
    'wrong-host', 'wrong-workspace', 'response-lost', 'timeout'] as const) {
    const { run, path } = fixture(t);
    const peer = createSyntheticConsentPeer({ callback });
    assert.equal((await run.register(peer)).status,
      (['deny', 'no-plan-consent'] as const).some(x => x === callback) ? 'denied' : 'held', callback);
    assert.deepEqual(syntheticConsentCounters(peer), { callbacks: 1, exchanges: 0 });
    assert.equal(ledger(run.directory, 'intent.sqlite')?.phase, 'held');
    assert.equal(ledger(run.directory, 'exchange.sqlite')?.phase, 'empty');
    held(run.directory, false);
    assert(!existsSync(path));
    assert.equal((await run.register(createSyntheticConsentPeer())).status, 'already-consumed');
  }
});

test('invalid_grant, lost exchange, missing or excess grant, and all identity mismatches hold without records or retry', async t => {
  for (const exchange of ['invalid-grant', 'response-lost', 'wrong-account', 'wrong-workspace',
    'wrong-client', 'wrong-issuer', 'wrong-audience', 'wrong-nonce', 'expired', 'bad-signature',
    'missing-grant', 'unexpected-grant'] as const) {
    const { run, path } = fixture(t);
    const peer = createSyntheticConsentPeer({ exchange });
    assert.equal((await run.register(peer)).status, 'held', exchange);
    assert.deepEqual(syntheticConsentCounters(peer), { callbacks: 1, exchanges: 1 }, exchange);
    held(run.directory, true);
    assert(!existsSync(path));
    const p2 = createSyntheticConsentPeer();
    assert.equal((await run.register(p2)).status, 'already-consumed');
    assert.deepEqual(syntheticConsentCounters(p2), { callbacks: 0, exchanges: 0 });
  }
});

test('unrecognized fake peer is rejected before claim; concurrent second call cannot exchange', async t => {
  const { run } = fixture(t);
  assert.equal((await run.register({})).status, 'denied');
  assert.equal(inspectSyntheticConsentSession(run.directory).state, 'unclaimed');
  const p1 = createSyntheticConsentPeer(), p2 = createSyntheticConsentPeer();
  const inFlight = run.register(p1);
  assert.equal(ledger(run.directory, 'intent.sqlite')?.phase, 'submitted');
  assert.equal(ledger(run.directory, 'exchange.sqlite')?.phase, 'submitted');
  held(run.directory, true);
  assert.equal((await run.register(p2)).status, 'already-consumed');
  assert.equal((await inFlight).status, 'verified-synthetic-receipt');
  assert.deepEqual(syntheticConsentCounters(p1), { callbacks: 1, exchanges: 1 });
  assert.deepEqual(syntheticConsentCounters(p2), { callbacks: 0, exchanges: 0 });
});

test('symlinked destination and unexpected existing file cannot be overwritten or leak a proof', async t => {
  for (const kind of ['link', 'existing'] as const) {
    const { run, path } = fixture(t);
    const canary = join(run.directory, 'fixture-canary');
    const bytes = 'fixture-do-not-change';
    const pending = run.register(createSyntheticConsentPeer());
    writeFileSync(canary, bytes, { mode: 0o600 });
    if (kind === 'link') symlinkSync(canary, path);
    else writeFileSync(path, bytes, { mode: 0o600 });
    assert.equal((await pending).status, 'held');
    assert.equal(readFileSync(path, 'utf8'), bytes);
    assert.equal(readFileSync(canary, 'utf8'), bytes);
    assert.deepEqual(readdirSync(join(run.directory, folder)), [name]);
    held(run.directory, true);
  }
});

test('world-readable or replaced owner storage is refused before proof publication', async t => {
  for (const kind of ['permissions', 'replaced', 'symlink'] as const) {
    const { run, path } = fixture(t);
    const store = join(run.directory, folder);
    const pending = run.register(createSyntheticConsentPeer());
    if (kind === 'permissions') chmodSync(store, 0o755);
    else {
      const original = join(run.directory, 'original');
      renameSync(store, original);
      if (kind === 'replaced') mkdirSync(store, { mode: 0o700 });
      else symlinkSync(original, store, 'dir');
    }
    assert.equal((await pending).status, 'held', kind);
    assert(!existsSync(path));
    held(run.directory, true);
  }
});

test('reopened acceptance requires both independent ledgers and exact protected bytes; no synthetic repair', async t => {
  for (const kind of ['bad-file-mode', 'forged-bytes', 'missing-receipt', 'missing-exchange-ledger', 'ledger-drift'] as const) {
    const { run, path } = fixture(t);
    assert.equal((await run.register(createSyntheticConsentPeer())).status, 'verified-synthetic-receipt');
    if (kind === 'bad-file-mode') chmodSync(path, 0o644);
    else if (kind === 'forged-bytes') {
      const content = readFileSync(path);
      content.writeUInt8(content.readUInt8(0) ^ 1, 0);
      writeFileSync(path, content);
    } else if (kind === 'missing-receipt') rmSync(path);
    else if (kind === 'missing-exchange-ledger') renameSync(join(run.directory, 'exchange.sqlite'), join(run.directory, 'old-exchange'));
    else {
      const db = new DatabaseSync(join(run.directory, 'exchange.sqlite'));
      try { db.exec("UPDATE pilot_request SET request='91d1748e-8872-4eb8-bf35-78a8b8ab80cb' WHERE id=1"); }
      finally { db.close(); }
    }
    held(run.directory, kind === 'missing-exchange-ledger' ? 'unknown' : true);
  }
});

test('exit during bound fake exchange leaves both durable records submitted and no receipt', async t => {
  const source = new URL('./support/siwc-consent-fixture.ts', import.meta.url);
  const code = `
    import { createSyntheticConsentPeer, createSyntheticConsentSession, syntheticConsentCounters }
      from ${JSON.stringify(source.href)};
    const run = createSyntheticConsentSession(), peer = createSyntheticConsentPeer();
    void run.register(peer);
    console.log(JSON.stringify({ directory: run.directory, count: syntheticConsentCounters(peer) }));
    process.exit(77);
  `;
  const child = spawn(process.execPath, ['--input-type=module','-e',code], { stdio: ['ignore','pipe','pipe'] });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const timeout = new AbortController();
  const [line] = await Promise.race([
    once(lines, 'line'),
    deadline(4_000, null, { signal: timeout.signal }).then(() => {
      child.kill();
      throw Error('synthetic child did not return fixture location');
    }),
  ]).finally(() => timeout.abort());
  const { directory, count } = JSON.parse(line as string);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const [codeResult] = await exit;
  assert.equal(codeResult, 77);
  assert.deepEqual(count, { callbacks: 1, exchanges: 1 });
  assert.equal(ledger(directory, 'intent.sqlite')?.phase, 'submitted');
  assert.equal(ledger(directory, 'exchange.sqlite')?.phase, 'submitted');
  assert.deepEqual(readdirSync(join(directory, folder)), []);
  held(directory, true);
});

test('demo emits only synthetic counts and safety status and refuses any arguments', () => {
  const script = fileURLToPath(new URL('../scripts/v2-siwc-consent-fixture.mjs', import.meta.url));
  // Some supported Node versions warn about node:sqlite on module import.
  // Keep all unrelated diagnostics visible and assert the entire remaining output.
  const runtime = ['--disable-warning=ExperimentalWarning', script];
  const denied = spawnSync(process.execPath, [...runtime, '--sign-in'], { encoding: 'utf8', timeout: 5000, env: {} });
  assert.equal(denied.status, 2);
  assert.equal(denied.stdout, '');
  assert.equal(denied.stderr, 'Usage: node scripts/v2-siwc-consent-fixture.mjs (synthetic only; no arguments)\n');
  const r = spawnSync(process.execPath, runtime, { encoding: 'utf8', timeout: 5000, env: {} });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  const json = JSON.parse(r.stdout);
  assert.equal(json.mode, 'synthetic-only');
  assert.equal(json.inspection.registrationReady, false);
  assert.equal(json.inspection.inferenceReady, false);
  assert.deepEqual(json.counts, { callbacks: 1, exchanges: 1 });
  assert(!r.stdout.includes('fixture-opaque'));
  assert(!r.stdout.includes('fixture-plus-61'));
  assert.throws(() => inspectSyntheticConsentSession('/tmp/anything-else'), /synthetic_dir/);
});
