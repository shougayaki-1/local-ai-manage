// #47 + #48 + #49, synthetic I/O only. Run with run-three.sh from a checkout
// containing the three accepted commits. Neither Codex CLI nor a provider is invoked.
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { CodexAdapter } from '../../src/v2/codex/adapter.ts';
import { outputSchema } from '../../src/v2/codex/evidence.ts';
import { settleOwnedLaunch } from '../../src/v2/execution-ownership/coordinator.ts';
import { OwnershipGate } from '../../src/v2/execution-ownership/gate.ts';
import { reserveTask } from '../../src/v2/lifecycle.ts';
import { admissionFor } from '../../src/v2/sqlite/database.ts';
import { SQLiteExecutionStore } from '../../src/v2/sqlite/store.ts';
import { supervisorChecks } from '../../src/v2/supervisor/delivery.ts';
import { SQLiteSupervisorJournal } from '../../src/v2/supervisor/sqlite-journal.ts';
import { nonReentrant, WorkerSupervisor } from '../../src/v2/supervisor/supervisor.ts';
import { fixtureChecks } from '../fixtures/execution-ownership.ts';
import { attempt, checkpoint, gateValue, id, ownedFixture, queued, reservation, spec } from '../fixtures/owned.ts';

const repo = '101';
const cwd = '/fixture/worktree';
const schemaPath = '/fixture/schema.json';
const transcript = readFileSync(new URL('../fixtures/codex-exec.jsonl', import.meta.url), 'utf8');
const policy = ['-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
  '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=false',
  '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
  '-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'shell_environment_policy.inherit="none"'];

// Fixed answers follow #47's synthetic stdio contract. Turn payloads and launch
// authority are deliberately distinct: the adapter cannot mint a checkpoint or an exit.
function wire(f, current, worker) {
  const { transport, profile, route } = f;
  const { intent, binding, input, number } = current;
  const native = id(700 + number);
  const turn = { id: 'one', itemsView: 'notLoaded', items: [], error: null };
  const thread = { id: native, model: route.model, reasoningEffort: route.effort, environments: null,
    cwd, ephemeral: false, modelProvider: 'openai', status: { type: 'idle' } };
  const responses = {
    initialize: { userAgent: 'codex_cli_rs/0.172.0', codexHome: profile.home },
    'account/read': { account: { type: 'chatgpt' } },
    'accountSession/list': { activeSessionId: 's', sessions: [{ isActive: true, sessionId: 's',
      userId: 'synthetic-subject', selectedWorkspaceAccountId: 'plan' }] },
    'model/list': { data: [{ model: route.model, hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
      nextCursor: null },
    'thread/start': { runtimeWorkspaceRoots: [cwd], activePermissionProfile: null, cwd, thread,
      modelProvider: 'openai', model: route.model, reasoningEffort: route.effort,
      sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [],
        excludeTmpdirEnvVar: true, excludeSlashTmp: true }, approvalPolicy: 'never', serviceTier: null },
    'turn/start': { turn: { ...turn, status: 'inProgress' } },
  };
  const prompt = input.kind === 'handoff' ? JSON.stringify([input.prompt, input.checkpoint.remainingWork]) : input.prompt;
  const auxiliary = new Set(['initialize', 'initialized', 'account/read', 'accountSession/list', 'model/list']);
  const pipes = [];
  function reap() {
    for (const { stdin, stdout } of pipes) {
      if (!stdin.writableEnded) stdin.end();
      if (!stdout.writableEnded) stdout.end();
    }
    assert.ok(pipes.every(p => p.stdin.writableEnded && p.stdout.writableEnded));
  }
  async function connect(request) {
    const purpose = (transport === 'exec' ? ['observe', 'preflight', 'execute'] : ['observe', 'execute'])[pipes.length];
    assert.ok(purpose, 'no second execute or fallback');
    reap(); // Synthetic Host, not the Adapter, owns auxiliary channel cleanup.
    const exec = transport === 'exec' && purpose === 'execute';
    const actual = {
      purpose, isolation: { loginSessionId: 's', subject: 'synthetic-subject', billingScope: 'plan', includedOnly: true },
      argv: exec ? ['exec', '--json', '--output-schema', schemaPath, ...policy, '-c', 'sandbox_mode="workspace-write"',
        '-c', 'model="pinned-model"', '-c', 'model_reasoning_effort="high"', '-']
        : ['app-server', '--listen', 'stdio://', ...policy],
      env: { CODEX_HOME: profile.home }, binaryIdentity: 'binary', version: '0.172.0', route,
      owner: purpose === 'observe' ? null : intent, spec: purpose === 'observe' ? null : binding,
      cwd: purpose === 'observe' ? profile.home : cwd, ...(exec && { schema: outputSchema }),
    };
    assert.deepEqual(request, actual);
    worker.channels.push(purpose);
    const stdout = new PassThrough();
    const frame = value => stdout.write(JSON.stringify(value) + '\n');
    const stdin = new Writable({
      final(done) { if (!stdout.writableEnded) stdout.end(); done(); },
      write(chunk, _encoding, done) {
        if (exec) {
          assert.equal(chunk.toString(), prompt);
          const data = transcript.replace(JSON.parse(transcript.split('\n')[0]).thread_id, native);
          stdout.write(f.incomplete ? data.split('\n').slice(0, -2).join('\n') + '\n' : data);
        } else {
          const message = JSON.parse(chunk.toString());
          const { method, params } = message;
          if (purpose !== 'execute') assert.ok(auxiliary.has(method));
          if (method !== 'initialized') {
            assert.ok(Object.hasOwn(responses, method), method);
            frame({ id: message.id, result: responses[method] });
          }
          if (method === 'turn/start') {
            assert.equal(params.input[0].text, prompt);
            assert.equal(params.threadId, native);
            assert.equal(params.effort, route.effort);
            assert.equal(params.model, route.model);
            frame({ method: 'turn/started', params: { threadId: native, ...responses[method] } });
            worker.finish = () => {
              if (f.incomplete) return stdout.end();
              frame({ method: 'item/completed', params: { threadId: native, turnId: turn.id,
                item: { type: 'agentMessage', moderation: null, id: 'answer', phase: 'final_answer',
                  text: '{"status":"completed","safe_to_open_pr":true}' } } });
              frame({ method: 'turn/completed', params: { threadId: native, turn: { ...turn, status: 'completed' } } });
            };
          }
        }
        done();
      },
    });
    pipes.push({ stdin, stdout });
    return { stdin, stdout, actual };
  }
  return { connect, reap, now: () => 100, nextQuotaSequence: () => 1 };
}

function syntheticHost(f) {
  return {
    boot: 'synthetic',
    spawn(key, binding, intent, input) {
      const current = f.current;
      assert.deepEqual({ binding, intent, input }, { binding: current.binding, intent: current.intent, input: current.input });
      assert.deepEqual(f.journal.read(intent).decision, { kind: 'spent', key });
      assert.equal(f.workers.has(intent.attemptId), false);
      const identity = { ...key, pid: 900 + current.number, group: 900 + current.number };
      const worker = { identity, channels: [], complete: false };
      f.workers.set(intent.attemptId, worker);
      const activation = Promise.withResolvers();
      const exit = Promise.withResolvers();
      const acknowledged = activation.promise.then(async () => {
        const { execution } = await f.store.readAttempt(intent);
        assert.equal(execution.reservation.status, 'launching');
        assert.equal(execution.launchClaimed, true);
        assert.deepEqual(execution.launchIntent, intent);
        const host = wire(f, current, worker);
        const adapter = new CodexAdapter(host, f.profile, { execution, cwd, source: current.source,
          transport: f.transport, checkpointId: current.seal.id, schemaPath });
        const discovery = await adapter.discover(f.route);
        assert.equal(discovery.find(c => c.operation === 'execute').status, 'supported');
        const run = await adapter.start(binding, intent, input);
        void run.completion.then(() => {
          host.reap();
          worker.complete = true;
          exit.resolve({ code: 0, signal: null });
        });
        return { effectiveRoute: f.route, run };
      });
      return {
        identity, acknowledged, exited: exit.promise,
        activate() {
          assert.deepEqual(f.journal.read(intent).decision.process, identity);
          activation.resolve();
        },
        abandon() { activation.reject(new Error('abandoned')); },
      };
    },
    async inspect(key, identity) {
      const worker = f.workers.get(f.current.intent.attemptId);
      assert.deepEqual(worker.identity, identity);
      assert.equal(key.nonce, identity.nonce);
      return worker.complete ? { status: 'empty', members: [] } : { status: 'live', members: [identity.pid] };
    },
    requestStop: () => assert.fail(),
  };
}

function open(f, mode = 'open') {
  const store = new SQLiteExecutionStore(f.dbPath);
  const journal = new SQLiteSupervisorJournal(f.journalPath, mode);
  const gate = new OwnershipGate(store.ledger, supervisorChecks(fixtureChecks().checks, journal));
  const deps = { gate, store, inbox: store, withAdmission: nonReentrant(admissionFor(f.dbPath)),
    repositoryIdFor: project => project === queued.projectId ? repo : null, dispatchFacts: () => f.facts };
  const external = { async verify(record) {
    const worker = f.workers.get(record.intent.attemptId);
    assert.deepEqual(record.decision.process, worker.identity);
    return worker.complete && f.independent ? 'terminated_and_reconciled' : 'unknown';
  } };
  const supervisor = new WorkerSupervisor({ deps, journal, host: syntheticHost(f), external, clock: { now: () => 110 } });
  Object.assign(f, { store, journal, deps, supervisor, gate });
}

function close(f) {
  f.store.close();
  f.journal.close();
}

function setup(t, transport, incomplete = false) {
  // Use only #49's synthetic seed facts. All actual lifecycle writes go to #48.
  const { currentOwner, audit, goodFacts } = ownedFixture(t);
  const route = { ...spec.route, effort: 'high' };
  const agent = { ...goodFacts.agent, adapterVersion: 'codex-v2.4', protocolVersion: '0.172.0' };
  const proofs = [{ ...goodFacts.capabilities[0], route, adapterVersion: agent.adapterVersion,
    protocolVersion: agent.protocolVersion, evidenceRef: 'synthetic/' + transport }];
  const profile = { home: '/fixture/' + goodFacts.backend.profile.id + '/1', loginSessionId: 's',
    account: goodFacts.backend.account, auth: goodFacts.backend.profile, agent, proofs, proofTransport: transport, windows: [] };
  const dir = mkdtempSync(join(tmpdir(), 'adapter-supervisor-'));
  const f = { dir, currentOwner, audit, profile, route, transport, incomplete, workers: new Map(),
    facts: { ...goodFacts, approvedRoute: route, capabilities: proofs, agent },
    dbPath: join(dir, 'domain.db'), journalPath: join(dir, 'supervisor.db') };
  open(f, 'create');
  t.after(() => { close(f); rmSync(dir, { recursive: true, force: true }); });
  f.store.ledger.initialize(repo, currentOwner);
  gateValue(f.gate.resume(repo, currentOwner));
  return f;
}

async function reserve(f, source) {
  const previous = await f.store.read(queued.id);
  const number = source ? 2 : 1;
  const attemptId = id(100 + number);
  const reservationId = id(200 + number);
  const fence = 'fence-' + number;
  const binding = { ...spec, attemptId, reservationId, fence, route: f.route,
    ...(source && { stage: 'repair', diff: source.diff, intent: { kind: 'handoff', checkpointId: source.id } }) };
  const ownerEpoch = f.currentOwner.epoch;
  const intent = { repositoryId: repo, engine: 'v2', gateRunId: gateValue(f.gate.reserve(repo, f.currentOwner)),
    taskId: queued.id, attemptId, reservationId, workerId: reservation.workerId, ownerEpoch, fence, worktree: spec.worktree };
  const seal = { ...checkpoint, id: id(300 + number), attemptId,
    diff: { ...binding.diff, head: 'head-' + number, digest: 'sha256:artifact-' + number } };
  const input = source ? { kind: 'handoff', checkpoint: source, prompt: 'retry' } : { kind: 'fresh', prompt: 'fixture' };
  // A clean candidate is not directly requeueable. Supply explicit synthetic
  // independent verification failure and use the task's sole authorized repair.
  const verdict = source && { scope: source.scope, checkpointId: source.id, diff: source.diff,
    verdict: 'failed', evidenceRef: 'synthetic-verification' };
  if (source) f.facts = { ...f.facts, observedDiff: binding.diff,
    continuation: { kind: 'handoff', authorized: true, checkpoint: source } };
  const execution = reserveTask(previous?.execution.task ?? queued,
    { ...attempt, number, id: attemptId, spec: binding },
    { ...reservation, id: reservationId, attemptId, fence, route: f.route, ownerEpoch }, f.facts, verdict);
  const revision = previous?.revision ?? 0;
  await f.store.commit(revision, { revision: revision + 1, execution }, f.audit);
  f.current = { intent, input, source, binding, number, seal };
  f.independent = false;
  return intent;
}

async function execute(f) {
  const { supervisor, current: { intent, input }, audit, store } = f;
  const run = await supervisor.start(intent, input, audit);
  assert.equal((await store.readAttempt(intent)).execution.reservation.status, 'active');
  const worker = f.workers.get(intent.attemptId);
  const consuming = supervisor.consume(intent, run, audit);
  if (f.transport === 'app-server') worker.finish();
  const completion = await run.completion;
  await consuming;
  assert.deepEqual(worker.channels, f.transport === 'exec' ? ['observe', 'preflight', 'execute'] : ['observe', 'execute']);
  assert.equal(worker.complete, true);
  const { execution } = await store.readAttempt(intent);
  assert.equal(execution.events[0].kind, 'session');
  assert.equal(execution.events[0].session.createdBy, intent.attemptId);
  assert.deepEqual(execution.events.map(e => e.sequence), execution.events.map((_, i) => i + 1));
  // EOF, process death and completion alone cannot release the Gate.
  assert.equal((await supervisor.recover(intent, audit)).terminal, undefined);
  assert.equal((await settleOwnedLaunch(f.deps, intent, audit)).ok, false);
  f.independent = true;
  assert.equal((await supervisor.recover(intent, audit)).terminal.kind, 'exit_confirmed');
  return completion;
}

async function release(f, loseReceipt = false) {
  const { current: { seal, intent }, audit } = f;
  const completion = await execute(f);
  assert.deepEqual(completion.outcome, { kind: 'candidate', checkpointId: seal.id });
  assert.equal((await settleOwnedLaunch(f.deps, intent, audit)).ok, false);
  // The transport is not trusted to seal an artifact; hand in the independent
  // seal (same candidate event) only after the agent and inventory are drained.
  await f.supervisor.ingest(intent, [completion], audit, seal);
  const before = await f.store.readAttempt(intent);
  assert.equal(before.execution.reservation.status, 'released');
  assert.equal(before.gateRelease, 'pending');
  assert.ok(f.store.pending().length && f.journal.pending(intent).length);
  if (loseReceipt) {
    f.store.commitReleasedAttempt = async () => {
      assert.deepEqual(f.store.ledger.cleared(repo, intent.gateRunId).intent, intent);
      throw new Error('lost_after_receipt');
    };
    await assert.rejects(settleOwnedLaunch(f.deps, intent, audit), /lost_after_receipt/);
    close(f);
    open(f);
    assert.equal((await f.store.readAttempt(intent)).gateRelease, 'pending');
    assert.equal(f.gate.reserve(repo, f.currentOwner).ok, false);
    await assert.rejects(f.supervisor.start(intent, f.current.input, audit));
  }
  gateValue(await settleOwnedLaunch(f.deps, intent, audit));
  assert.deepEqual(await f.supervisor.replay(intent, audit), []);
  gateValue(await settleOwnedLaunch(f.deps, intent, audit));
  assert.deepEqual(f.store.pending(), []);
  assert.deepEqual(f.journal.unresolved(repo), []);
  assert.deepEqual(f.journal.pending(intent), []);
  assert.equal(f.store.ledger.read(repo).run, null);
  const record = await f.store.readAttempt(intent);
  assert.equal(record.gateRelease, 'confirmed');
  assert.equal(record.execution.reservation.status, 'released');
  assert.equal(record.execution.task.status, 'verifying');
  assert.deepEqual(record.execution.journal.commands.at(-1).checkpoint, seal);
  assert.deepEqual(record.execution.launchReports.map(r => r.kind), ['started']);
  assert.deepEqual(record.execution.exitReports.map(r => r.kind), ['exit_confirmed']);
  assert.equal(record.execution.events.filter(e => e.kind === 'complete').length, 1);
  return record;
}

async function restore(f) {
  const file = join(f.dir, 'domain.archive');
  const digest = await f.store.backup(file);
  close(f);
  assert.equal(existsSync(f.journalPath + '-wal'), false);
  const copy = join(f.dir, 'restored-supervisor.db');
  copyFileSync(f.journalPath, copy);
  assert.deepEqual(readFileSync(copy), readFileSync(f.journalPath));
  f.dbPath = join(f.dir, 'restored-domain.db');
  f.journalPath = copy;
  open(f);
  await f.store.restore(file, digest);
  assert.deepEqual(f.store.ledger.read(repo).owner, f.currentOwner);
}

for (const transport of ['app-server', 'exec']) {
  test(transport + ' / actual adapter to Gate ACK / receipt interruption / paired restore / repair Attempt', async t => {
    const f = setup(t, transport);
    const first = await reserve(f);
    const record = await release(f, true);
    const history = f.journal.history(first);
    await restore(f);
    assert.deepEqual(await f.store.readAttempt(first), record);
    assert.deepEqual(f.journal.history(first), history);
    const second = await reserve(f, record.execution.journal.commands.at(-1).checkpoint);
    assert.notEqual(second.gateRunId, first.gateRunId);
    const repaired = await release(f);
    assert.equal(repaired.execution.task.repairsUsed, 1);
    assert.deepEqual(await f.store.readAttempt(first), record);
    assert.deepEqual(f.journal.history(first), history);
    assert.equal(f.workers.size, 2);
    const entries = f.store.verify().entries.map(e => e.change);
    assert.equal(entries.filter(e => e.kind === 'gate' && e.cleared).length, 2);
    assert.equal(entries.filter(e => e.kind === 'attempt' && e.confirmed).length, 2);
    for (const intent of [first, second]) for (const item of f.journal.history(intent)) {
      assert.equal(entries.filter(e => e.kind === 'processed' && e.id === item.id).length, 1);
    }
    t.diagnostic(JSON.stringify({ transport, attempts: f.workers.size, domain: repaired.execution.reservation.status,
      gate: repaired.gateRelease, inbox: f.store.pending().length, journal: f.journal.unresolved(repo).length }));
  });

  test(transport + ' / truncated transcript remains held after restart without another execution', async t => {
    const f = setup(t, transport, true);
    const intent = await reserve(f);
    assert.equal(await execute(f), null);
    close(f);
    open(f);
    await f.supervisor.replay(intent, f.audit);
    const record = await f.store.readAttempt(intent);
    assert.notEqual(record.execution.reservation.status, 'released');
    assert.equal(record.gateRelease, 'pending');
    assert.equal((await settleOwnedLaunch(f.deps, intent, f.audit)).ok, false);
    assert.equal(f.store.ledger.cleared(repo, intent.gateRunId), null);
    assert.equal(f.gate.reserve(repo, f.currentOwner).ok, false);
    await assert.rejects(f.supervisor.start(intent, f.current.input, f.audit));
    assert.equal(f.workers.size, 1);
    f.store.verify();
  });
}
