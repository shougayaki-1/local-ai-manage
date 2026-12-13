import { createHash, randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { isDeepStrictEqual as equal } from 'node:util';
import { CodexAdapter, type CodexHost, type Invocation } from '../../src/v2/codex/adapter.ts';
import { outputSchema } from '../../src/v2/codex/evidence.ts';
import type { Profile } from '../../src/v2/codex/profile.ts';
import { deferred, FakeAgentAdapter, fakeRun } from '../../src/v2/fakes.ts';
import type { LaunchIntent } from '../../src/v2/launch-intent.ts';
import { parseId, type RunSpec, type Session } from '../../src/v2/model.ts';
import type { StartInput } from '../../src/v2/ports.ts';
import { check } from '../../src/v2/runtime-status/catalog.ts';
import type { FixtureLedger } from '../../src/v2/runtime-status/fixture-ledger.ts';
import type { ProcessHost, ProcessIdentity, Reconciler } from '../../src/v2/supervisor/ports.ts';
import type { Sources } from './control-projects.ts';
import type { CanaryWork } from './canary-projects.ts';

export type WorkerFaults = { abnormalExit?: boolean; holdProof?: boolean; lostAck?: boolean; wrongBytes?: boolean };

// Build the diff from an isolated one-file edit at execution time. The
// pre-authorized catalog is an independent oracle, not the source of bytes.
// A completed turn, even from the approved route, cannot supply its own seal.
function edit(work: CanaryWork, wrongBytes: boolean) {
  const [name, before, intended] = work.followUp || work.slot.ordinal === 18
    ? ['action.txt', '決定', '保存'] : work.slot.ordinal === 7 ? ['link.txt', 'もどる', '戻るる'] : ['title.txt', 'メモ', 'メモ一覧'];
  const after = wrongBytes ? '不一致' : intended;
  const body = ['diff --git a/' + name + ' b/' + name, '--- a/' + name, '+++ b/' + name, '@@ -1 +1 @@',
    '-' + before, '+' + after, ''].join('\n');
  const sha = (input: string) => createHash('sha256').update(input).digest('hex');
  const diff = { base: sha(before + '\n'), head: sha(after + '\n'), digest: 'sha256:' + sha(body) };
  return { body, diff };
}

const frozen = ['-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
  '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=false',
  '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
  '-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'shell_environment_policy.inherit="none"'];
const schemaPath = '/fixture/output.json';
const answer = '{"status":"completed","safe_to_open_pr":true}';

// Only memory streams: no binary, file, auth material, network or endpoint.
// Check the invocation separately instead of echoing the request as evidence.
function channels(work: CanaryWork, profile: Profile, intent: LaunchIntent, input: StartInput,
  source: Sources, log: string[], abnormal: boolean) {
  const { spec } = work;
  const { route } = spec;
  const { loginSessionId, account, home, proofTransport } = profile;
  const cwd = '/fixture/' + spec.worktree.identity;
  const threadId = randomUUID();
  const turn = { id: 'synthetic', itemsView: 'notLoaded', items: [], error: null };
  const responses = {
    initialize: { userAgent: 'codex_cli_rs/0.172.0', codexHome: home },
    'account/read': { account: { type: 'chatgpt' } },
    'accountSession/list': { activeSessionId: loginSessionId, sessions: [{ isActive: true, sessionId: loginSessionId,
      userId: account.subject, selectedWorkspaceAccountId: account.billingScope }] },
    'model/list': { data: [{ model: 'synthetic-pro', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
      nextCursor: null },
    'thread/start': { runtimeWorkspaceRoots: [cwd], activePermissionProfile: null, cwd,
      thread: { id: threadId, model: route.model, reasoningEffort: route.effort, environments: null,
        cwd, ephemeral: false, modelProvider: 'openai', status: { type: 'idle' } },
      modelProvider: 'openai', model: route.model, reasoningEffort: route.effort,
      sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [],
        excludeTmpdirEnvVar: true, excludeSlashTmp: true }, approvalPolicy: 'never', serviceTier: null },
    'turn/start': { turn: { ...turn, status: 'inProgress' } },
  };
  const order: Invocation['purpose'][] = proofTransport === 'exec' ? ['observe', 'preflight', 'execute'] : ['observe', 'execute'];
  const all: { stdin: Writable; stdout: PassThrough }[] = [];
  function close() {
    for (const { stdin, stdout } of all) {
      if (!stdin.writableEnded) stdin.end();
      if (!stdout.writableEnded) stdout.end();
    }
  }
  const host: CodexHost = {
    now: source.clock.now,
    nextQuotaSequence() { throw Error('unsupported'); },
    async connect(request) {
      const purpose = order[all.length];
      check(purpose, 'stale');
      const exec = proofTransport === 'exec' && purpose === 'execute';
      const actual: Invocation = {
        purpose, isolation: { loginSessionId, subject: account.subject, billingScope: account.billingScope, includedOnly: true },
        argv: exec ? ['exec', '--json', '--output-schema', schemaPath, ...frozen, '-c', 'sandbox_mode="workspace-write"',
          '-c', 'model="synthetic-pro"', '-c', 'model_reasoning_effort="high"', '-']
          : ['app-server', '--listen', 'stdio://', ...frozen],
        env: { CODEX_HOME: home }, binaryIdentity: 'binary', version: '0.172.0', route,
        owner: purpose === 'observe' ? null : intent, spec: purpose === 'observe' ? null : spec,
        cwd: purpose === 'observe' ? home : cwd, ...(exec && { schema: outputSchema }),
      };
      check(equal(actual, request), 'route_denied');
      close();
      log.push(proofTransport + ':' + purpose);
      const stdout = new PassThrough();
      const frame = (data: unknown) => stdout.write(JSON.stringify(data) + '\n');
      const stdin = new Writable({
        final(done) { if (!stdout.writableEnded) stdout.end(); done(); },
        write(chunk, _encoding, done) {
          try {
            if (exec) {
              check(String(chunk) === input.prompt);
              frame({ type: 'thread.started', thread_id: threadId });
              frame({ type: 'turn.started' });
              if (!abnormal) {
                frame({ type: 'item.completed', item: { id: 'result', type: 'agent_message', text: answer } });
                frame({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
              }
            } else {
              const { id, method, params } = JSON.parse(String(chunk));
              if (method !== 'initialized') {
                check(Object.hasOwn(responses, method));
                if (method === 'turn/start' || method === 'thread/start') check(purpose === 'execute');
                frame({ id, result: responses[method as keyof typeof responses] });
              }
              if (method === 'turn/start') {
                check(params.threadId === threadId && params.input[0].text === input.prompt
                  && params.model === route.model && params.effort === route.effort);
                frame({ method: 'turn/started', params: { threadId, ...responses['turn/start'] } });
                if (abnormal) stdout.end();
                else {
                  frame({ method: 'item/completed', params: { threadId, turnId: turn.id,
                    item: { type: 'agentMessage', moderation: null, id: 'result', phase: 'final_answer', text: answer } } });
                  frame({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
                }
              }
            }
            done();
          } catch { done(Error('fixture_protocol')); }
        },
      });
      all.push({ stdin, stdout });
      return { stdin, stdout, actual };
    },
  };
  return { host, cwd, close };
}

async function openCode(work: CanaryWork, intent: LaunchIntent, input: StartInput, source: Sources, abnormal: boolean) {
  const { spec, row } = work;
  const session: Session = { id: parseId(randomUUID()), revision: 1, taskId: spec.scope.taskId, createdBy: spec.attemptId,
    nativeId: randomUUID(), namespace: spec.sessionNamespace, route: spec.route, worktree: spec.worktree, status: 'active' };
  const h = { version: 1 as const, occurredAt: source.clock.now(), attemptId: spec.attemptId };
  const agent = new FakeAgentAdapter(async () => {
    const result = fakeRun([{ ...h, sequence: 1, kind: 'session', session },
      { ...h, sequence: 2, kind: 'progress', messageRef: 'canary-opencode' }]);
    result.complete(abnormal ? null : { ...h, sequence: 3, kind: 'complete', outcome: { kind: 'candidate', checkpointId: work.seal.id } });
    return result.run;
  }, row.runtime.capabilities);
  check((await agent.discover()).some(c => c.operation === 'execute' && equal(c.route, spec.route)), 'route_denied');
  return agent.start(spec, intent, input);
}

type Process = { intent: LaunchIntent; identity: ProcessIdentity; stopped: boolean; calls: string[];
  output?: ReturnType<typeof edit> };
export function isolatedWorkers(source: Sources, resolve: (spec: RunSpec) => CanaryWork,
  ledger: () => FixtureLedger, faults: WorkerFaults, permit: () => void) {
  const processes = new Map<string, Process>();
  const host: ProcessHost = {
    boot: 'synthetic-canary',
    spawn(key, spec, intent, input) {
      permit();
      const work = resolve(spec);
      const { row, seal } = work;
      check(equal(input, row.ticket.input) && equal(spec, work.spec) && intent.repositoryId === row.repo
        && !processes.has(intent.attemptId), 'stale');
      const pid = 9300 + processes.size;
      const identity = { ...key, pid, group: pid };
      const proc: Process = { intent: structuredClone(intent), identity, stopped: false, calls: [] };
      processes.set(intent.attemptId, proc);
      const launch = deferred<boolean>();
      const exit = deferred<{ code: number; signal: null }>();
      const abnormal = !!faults.abnormalExit;
      const finish = (code: number) => { proc.stopped = true; exit.resolve({ code, signal: null }); };
      const acknowledged = launch.promise.then(async enabled => {
        check(enabled, 'forbidden');
        const execution = await ledger().launching(intent, identity);
        permit();
        const { account, profile } = source.accounts.forDispatch(spec.route, row.agent);
        check(equal(account, row.account) && equal(execution.attempt.spec, spec), 'auth_error');
        if (faults.lostAck) throw Error('lost_ack');
        const connect = async () => {
          if (row.agent.kind === 'opencode') {
            proc.calls.push('opencode:execute');
            return openCode(work, intent, input, source, abnormal);
          }
          check(row.agent.kind === 'codex');
          const proofTransport = work.slot.ordinal === 7 ? 'exec' : 'app-server';
          const adapterProfile: Profile = { agent: row.agent, account, auth: profile,
            home: '/fixture/profile/' + profile.id + '/' + profile.generation, loginSessionId: 'synthetic-' + row.repo,
            proofTransport, proofs: row.runtime.capabilities, windows: [] };
          const wire = channels(work, adapterProfile, intent, input, source, proc.calls, abnormal);
          try {
            const adapter = new CodexAdapter(wire.host, adapterProfile,
              { execution, cwd: wire.cwd, checkpointId: seal.id, transport: proofTransport, schemaPath });
            check((await adapter.discover(spec.route)).some(p => p.operation === 'execute' && p.status === 'supported'),
              'route_denied');
            permit();
            source.accounts.forDispatch(spec.route, row.agent);
            const run = await adapter.start(spec, intent, input);
            void run.completion.then(wire.close, wire.close);
            return run;
          } catch (error) { wire.close(); throw error; }
        };
        const run = await connect();
        void run.completion.then(event => {
          if (!abnormal && event?.outcome.kind === 'candidate' && event.attemptId === intent.attemptId
            && event.outcome.checkpointId === seal.id) proc.output = edit(work, !!faults.wrongBytes);
          finish(abnormal ? 1 : 0);
        }, () => finish(1));
        return { run, effectiveRoute: spec.route };
      });
      void acknowledged.catch(() => finish(1));
      return { identity, exited: exit.promise, acknowledged, activate() { permit(); launch.resolve(true); },
        abandon() { launch.resolve(false); } };
    },
    async inspect(key, identity) {
      const proc = Array.from(processes.values()).find(p => p.identity.nonce === key.nonce);
      if (!proc || !equal(proc.identity, identity)) return { status: 'unknown', members: [] };
      return proc.stopped ? { status: 'empty', members: [] } : { status: 'live', members: [proc.identity.pid] };
    },
    requestStop() { throw Error('unsupported'); },
  };
  const external: Reconciler = {
    async verify(record) {
      const proc = processes.get(record.intent.attemptId);
      return !faults.holdProof && proc?.stopped && equal(proc.intent, record.intent) && record.decision?.kind === 'spent'
        && equal(proc.identity, record.decision.process) && record.decision.death
        ? 'terminated_and_reconciled' : 'unknown';
    },
  };
  function material(work: CanaryWork, intent: LaunchIntent) {
    const proc = processes.get(intent.attemptId);
    const output = proc?.output;
    check(output && proc.stopped && equal(proc.intent, intent) && work.spec.attemptId === intent.attemptId
      && work.slot.repositoryId === intent.repositoryId && work.row.task.id === intent.taskId
      && work.spec.diff.base === output.diff.base && equal(output.diff, work.seal.diff)
      && work.seal.artifactDigest === output.diff.digest && output.body === work.body, 'evidence_required');
    return { body: output.body, seal: structuredClone(work.seal) };
  }
  return { host, external, material, trace: () => Array.from(processes.values(), p => ({
    repositoryId: p.intent.repositoryId, attempt: p.intent.attemptId, stopped: p.stopped, calls: [...p.calls],
  })) };
}
