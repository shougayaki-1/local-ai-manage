import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import {
  createFakeSiwcPeer, createSiwcSimulation, fakeCandidateMarkdown, fakeSiwcCalls,
  fakeSiwcSnapshot, inspectSiwcSimulation, siwcSimulationBinding,
} from './support/siwc-simulation.ts';

function fixture(t: TestContext) {
  const run = createSiwcSimulation();
  t.after(() => {
    run.close();
    rmSync(run.directory, { recursive: true, force: true });
  });
  return run;
}

function assertUnclaimed(directory: string) {
  assert.deepEqual(inspectSiwcSimulation(directory), { consumed: false, state: 'unclaimed' });
}
function assertHeld(directory: string) {
  assert.deepEqual(inspectSiwcSimulation(directory), { consumed: true, state: 'held' });
}

test('simulated exact #61 returns only an in-memory text preview; prototype is outside the server compilation root', async t => {
  const run = fixture(t);
  const peer = createFakeSiwcPeer();
  assertUnclaimed(run.directory);
  const result = await run.attempt(peer);
  assert.equal(result.status, 'preview');
  if (result.status !== 'preview') return;
  assert.equal(result.candidate.status, 'synthetic-preview-only');
  assert.equal(result.candidate.target, siwcSimulationBinding.target);
  assert.equal(result.candidate.markdown, fakeCandidateMarkdown);
  assert.equal(fakeSiwcCalls(peer), 1);
  assert.deepEqual(readdirSync(run.directory), ['intent.sqlite']);
  assert(!readFileSync(join(run.directory, 'intent.sqlite')).includes(Buffer.from('Local AI Manage v2 用語集')));
  const beforeInspect = readFileSync(join(run.directory, 'intent.sqlite'));
  assert.deepEqual(inspectSiwcSimulation(run.directory), { consumed: true, state: 'preview-not-retained' });
  assert(readFileSync(join(run.directory, 'intent.sqlite')).equals(beforeInspect));
  assert.equal((await run.attempt(createFakeSiwcPeer())).status, 'already-consumed');
  const config = JSON.parse(readFileSync(new URL('../tsconfig.server.json', import.meta.url), 'utf8'));
  assert.deepEqual(config.include, ['src/**/*.ts']);
  assert(relative(realpathSync(new URL('../src', import.meta.url)),
    fileURLToPath(new URL('./support/siwc-simulation.ts', import.meta.url))).startsWith('..' + sep));
});

test('an absent peer, production attestation, or unexpected fields cannot become means of execution', async t => {
  const run = fixture(t);
  assert.equal((await run.attempt(Object.freeze({}))).status, 'denied');
  assertUnclaimed(run.directory);
  for (const observation of [
    { ...fakeSiwcSnapshot(), evidenceClass: 'production-signed' },
    { ...fakeSiwcSnapshot(), realApiEndpoint: 'https://example.invalid' },
    { ...fakeSiwcSnapshot(), binding: { ...siwcSimulationBinding, prompt: 'arbitrary prompt' } },
  ]) {
    const peer = createFakeSiwcPeer({ observations: [observation] });
    assert.equal((await run.attempt(peer)).status, 'denied');
    assert.equal(fakeSiwcCalls(peer), 0);
    assertUnclaimed(run.directory);
  }
});

test('every fixed scope mismatch is denied prior to the durable claim', async t => {
  const run = fixture(t);
  for (const [key, value] of Object.entries({
    lane: 'live', issue: 62, issueId: '6993028932', issueDigest: 'sha256:altered', repositoryId: '1',
    repository: 'fake-repo', ref: 'main', head: 'a'.repeat(40), tree: 'c'.repeat(40),
    route: 'native', provider: 'not-openai', account: 'different-account',
    workspace: 'different-workspace', app: 'different-app', model: 'different-model', effort: 'high',
    target: 'README.md', result: 'apply', maxBytes: 20_000, promptDigest: 'sha256:other',
  })) {
    const sample = fakeSiwcSnapshot();
    const peer = createFakeSiwcPeer({ observations: [ { ...sample, binding: { ...sample.binding, [key]: value } } ] });
    assert.deepEqual(await run.attempt(peer), { status: 'denied' }, key);
    assert.equal(fakeSiwcCalls(peer), 0, key);
    assertUnclaimed(run.directory);
  }
});

test('cap must bind the same app+account, deny credits separately and have live simulated plan consent', async t => {
  const run = fixture(t);
  const sample = fakeSiwcSnapshot();
  for (const x of [
    { appCap: { ...sample.appCap, percent: 100 } }, { appCap: { ...sample.appCap, percent: 0 } },
    { appCap: { ...sample.appCap, percent: 100.1 } }, { appCap: { ...sample.appCap, percent: '25' } },
    { appCap: { ...sample.appCap, app: 'other' } }, { appCap: { ...sample.appCap, account: 'other' } },
    { appCap: { ...sample.appCap, bindingDigest: 'sha256:from-other-scope' } },
    { creditDeny: { ...sample.creditDeny, deny: false } },
    { creditDeny: { ...sample.creditDeny, separatelyApproved: false } },
    { creditDeny: { ...sample.creditDeny, source: sample.appCap.source } },
    { planConsent: { ...sample.planConsent, planUseConsented: false } },
    { planConsent: { ...sample.planConsent, currentIncludedUseAllowed: false } },
    { planConsent: { ...sample.planConsent, notRateLimited: false } },
    { approval: { ...sample.approval, approve: 'execute-and-publish' } },
    { approval: { ...sample.approval, approve: undefined } },
    { accountAndModel: { ...sample.accountAndModel, available: false } },
  ]) {
    const peer = createFakeSiwcPeer({ observations: [{ ...sample, ...x }] });
    assert.equal((await run.attempt(peer)).status, 'denied');
    assert.equal(fakeSiwcCalls(peer), 0);
    assertUnclaimed(run.directory);
  }
});

test('stale, future-dated, overlong, missing, or malformed observations never reserve', async t => {
  const run = fixture(t);
  const now = Date.now();
  const live = fakeSiwcSnapshot(now);
  for (const sample of [
    fakeSiwcSnapshot(now - 10_000),
    fakeSiwcSnapshot(now + 10_000),
    { ...live, approval: { ...live.approval, validUntil: now + 30_000 } },
    { ...live, appCap: { ...live.appCap, observedAt: Number.NaN } },
    { ...live, approval: null },
  ]) {
    const peer = createFakeSiwcPeer({ observations: [sample] });
    assert.equal((await run.attempt(peer)).status, 'denied');
    assert.equal(fakeSiwcCalls(peer), 0);
    assertUnclaimed(run.directory);
  }
});

test('a second admission cannot race to the fake provider while first is durably submitted', async t => {
  const run = fixture(t);
  const p1 = createFakeSiwcPeer();
  const p2 = createFakeSiwcPeer();
  const a = run.attempt(p1);
  const b = run.attempt(p2);
  assertHeld(run.directory);
  const reported = await Promise.all([a, b]);
  assert.deepEqual(reported.map(x => x.status), ['preview', 'already-consumed']);
  assert.equal(fakeSiwcCalls(p1), 1);
  assert.equal(fakeSiwcCalls(p2), 0);
});

test('post-claim cap, credit, model and operator revisions or time rollback hold without a send', async t => {
  const sample = fakeSiwcSnapshot();
  for (const mutation of [
    { appCap: { ...sample.appCap, percent: 35 } },
    { creditDeny: { ...sample.creditDeny, separatelyApproved: false } },
    { accountAndModel: { ...sample.accountAndModel, revision: 'fixture-model-2' } },
    { approval: { ...sample.approval, revision: 'fixture-approved-again' } },
    { approval: { ...sample.approval, observedAt: sample.approval.observedAt - 1,
      validUntil: sample.approval.validUntil - 1 } },
    { approval: { ...sample.approval, validUntil: sample.approval.observedAt } },
  ]) {
    const run = fixture(t);
    const p = createFakeSiwcPeer({ observations: [sample, { ...sample, ...mutation }, sample] });
    assert.equal((await run.attempt(p)).status, 'held');
    assert.equal(fakeSiwcCalls(p), 0);
    assertHeld(run.directory);
    assert.equal((await run.attempt(createFakeSiwcPeer())).status, 'already-consumed');
  }
});

test('final billing, approval and freshness drift cannot expose an acquired preview', async t => {
  const sample = fakeSiwcSnapshot();
  for (const mutation of [
    { planConsent: { ...sample.planConsent, notRateLimited: false } },
    { creditDeny: { ...sample.creditDeny, deny: false } },
    { approval: { ...sample.approval, revision: 'fixture-approved-again' } },
    { accountAndModel: { ...sample.accountAndModel, validUntil: sample.accountAndModel.observedAt } },
  ]) {
    const run = fixture(t);
    const p = createFakeSiwcPeer({ observations: [sample, sample, { ...sample, ...mutation }] });
    assert.equal((await run.attempt(p)).status, 'held');
    assert.equal(fakeSiwcCalls(p), 1);
    assertHeld(run.directory);
  }
});

test('429, 503, partial, timeout, error and response loss never release the one-shot intent', async t => {
  for (const reply of ['429', '503', 'partial', 'silence', 'reject', 'lost'] as const) {
    const run = fixture(t);
    const peer = createFakeSiwcPeer({ reply });
    assert.equal((await run.attempt(peer)).status, 'held', reply);
    assert.equal(fakeSiwcCalls(peer), 1, reply);
    assertHeld(run.directory);
    assert.equal((await run.attempt(createFakeSiwcPeer())).status, 'already-consumed', reply);
  }
});

test('a truncated or contradictory result, wrong target, or malformed UTF-8 cannot become a preview', async t => {
  for (const reply of [
    { kind: 'partial', terminal: true },
    { kind: 'success', terminal: false },
    { kind: 'success', terminal: null },
    { kind: 'success', terminal: undefined },
    { kind: 'success', request: 'other' },
    { kind: 'success', request: null },
    { kind: 'success', target: 'README.md' },
    { kind: 'success', bindingDigest: 'sha256:bad' },
    { kind: 'success', content: null },
    { kind: 'success', content: Uint8Array.from([0xc3, 0x28]) },
    { kind: 'success', content: new Uint8Array(16 * 1024 + 1) },
    { kind: 'success', content: Buffer.from(fakeCandidateMarkdown.replace('## 待機', '## 別項目')) },
    { kind: 'success', content: Buffer.from(fakeCandidateMarkdown.replace('## 待機', '## 待機\r')) },
    { kind: 'success', content: Buffer.from(fakeCandidateMarkdown.replace('まで', 'まで\u2066')) },
    { kind: 'success', content: Buffer.from(fakeCandidateMarkdown.replace('まで', '<style>')) },
    { kind: 'success', content: Buffer.from(fakeCandidateMarkdown.replace('まで', 'https://example.invalid')) },
  ] as const) {
    const run = fixture(t);
    const peer = createFakeSiwcPeer({ reply });
    assert.equal((await run.attempt(peer)).status, 'held');
    assert.equal(fakeSiwcCalls(peer), 1);
    assertHeld(run.directory);
  }
});

test('hard-stop after claim is still held on read-only restart, without publishing candidate or retry', async t => {
  const source = new URL('./support/siwc-simulation.ts', import.meta.url);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createFakeSiwcPeer, createSiwcSimulation, fakeSiwcCalls } from ${JSON.stringify(source.href)};
    const run = createSiwcSimulation(), peer = createFakeSiwcPeer({ reply: 'silence' });
    void run.attempt(peer);
    console.log(JSON.stringify({ directory: run.directory, fakeCalls: fakeSiwcCalls(peer) }));
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout });
  t.after(() => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const [line] = await once(lines, 'line');
  const { directory, fakeCalls } = JSON.parse(line as string);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.equal(fakeCalls, 1);
  const db = new DatabaseSync(join(directory, 'intent.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT phase FROM pilot_request WHERE id=1').get()?.phase, 'submitted'); }
  finally { db.close(); }
  child.kill('SIGKILL');
  const [code, signal] = await exit;
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
  assertHeld(directory);
  assert.deepEqual(readdirSync(directory), ['intent.sqlite']);
});

test('reopening a native database path or allowing arguments in the demo is rejected', () => {
  assert.throws(() => inspectSiwcSimulation('/tmp/scheduler.sqlite'), /synthetic_directory/);
  const path = fileURLToPath(new URL('../scripts/v2-siwc-simulation.mjs', import.meta.url));
  const bad = spawnSync(process.execPath, [path, '--execute'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  const good = spawnSync(process.execPath, [path], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stderr);
  const report = JSON.parse(good.stdout);
  assert.equal(report.mode, 'synthetic-only');
  assert.equal(report.realServiceReady, false);
  assert.equal(report.deployed, false);
  assert.equal(report.fakeCalls, 1);
});
