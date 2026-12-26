import { uniqueProofs } from '../capability-proof.ts';
import { effective, validateThread } from './permissions.ts';
import { isDeepStrictEqual as equal } from 'node:util';
import { isAbsolute, resolve, basename, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sameRoute, supports } from '../authority.ts';
import { matchesExecution, validLaunchIntent } from '../launch-intent.ts';
import { resumeSource } from '../lifecycle.ts';
import type { Execution } from '../lifecycle.ts';
import { parseId } from '../model.ts';
import type { AccountIdentity, Capability, CapabilityOperation, Checkpoint, ExecutionOwner,
  Id, RunRoute, RunSpec, Session } from '../model.ts';
import { snapshotStartInput, startInputMatches } from '../observations.ts';
import type { AgentAdapter, AgentRun, Clock, StartInput } from '../ports.ts';
import { Turn, outputSchema } from './evidence.ts';
import { catalog, identity, quotas, validateProfile } from './profile.ts';
import type { Profile } from './profile.ts';
import { Rpc, claimPipes, check, object, readLines, token } from './stdio.ts';
import type { Obj, Pipes } from './stdio.ts';

type Binding = {
  execution: Execution;
  source?: Session | Checkpoint;
  cwd: string;
  checkpointId: Id<'checkpoint'>;
  transport: 'app-server' | 'exec';
  schemaPath?: string;
};

export type Invocation = {
  purpose: 'observe' | 'preflight' | 'execute';
  argv: string[];
  env: { CODEX_HOME: string };
  binaryIdentity: string;
  version: string;
  route: RunRoute;
  owner: ExecutionOwner | null;
  spec: RunSpec | null;
  cwd: string;
  schema?: typeof outputSchema;
  isolation: {
    loginSessionId: string;
    subject: string;
    billingScope: string;
    includedOnly: true;
  };
};

// Supervisor supplies isolated, attested pipes, including a trusted schema path for exec.
// No process, credential, store or publication handles cross this boundary.
export type CodexHost = Clock & {
  connect(request: Invocation): Promise<Pipes & { actual: Invocation }>;
  /** Optional host-side admission fence and same-connection checks; self-host requires both. */
  assertCurrent?(): void;
  beforeTurn?(): void;
  verifyProvider?(rpc: Rpc): Promise<void>;
  nextQuotaSequence(pool: Id<'quotaPool'>): number;
};

const policy = ['-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
  '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=false',
  '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
  '-c', 'sandbox_workspace_write.writable_roots=[]',
  '-c', 'shell_environment_policy.inherit="none"'];
export function codexAppServerArguments(): string[] {
  return ['app-server', '--listen', 'stdio://', ...policy];
}

const operations = ['execute', 'native_resume', 'steer', 'cancel'] as const;
const inputText = (text: string) => [{ type: 'text', text, text_elements: [] }];

// A void callback can still return a promise at runtime. Never send on an
// unresolved check, even if it ultimately succeeds.
function checkedAdmission(result: unknown) {
  if (result instanceof Promise) void result.catch(() => {});
  check(result === undefined, 'codex_admission');
}

export class CodexAdapter implements AgentAdapter {
  private host: CodexHost;
  private profile: Profile;
  private binding?: Binding;
  private claimed = false;
  private checking = false;
  private active?: { owner: ExecutionOwner; rpc: Rpc; threadId: string; turn: Turn; cancelling: boolean };

  constructor(host: CodexHost, profile: Profile, binding?: Binding) {
    this.host = host;
    this.profile = structuredClone(profile);
    this.binding = structuredClone(binding);
    check(isAbsolute(profile.home) && resolve(profile.home) === profile.home && basename(profile.home) === String(profile.auth.generation)
      && basename(dirname(profile.home)) === parseId(profile.auth.id), 'codex_home');
  }

  private async pipes(route: RunRoute, owner: ExecutionOwner | null, argv: string[], schema?: typeof outputSchema) {
    const { agent, home } = this.profile;
    const { loginSessionId, account } = this.profile;
    const purpose = !owner ? 'observe' : this.binding!.transport === 'exec' && !schema ? 'preflight' : 'execute';
    const request: Invocation = { purpose, argv,
      isolation: { loginSessionId, subject: account.subject, billingScope: account.billingScope, includedOnly: true }, env: { CODEX_HOME: home }, binaryIdentity: agent.binaryIdentity,
      version: agent.protocolVersion, route, owner, spec: owner ? this.binding!.execution.attempt.spec : null,
      cwd: owner ? this.binding!.cwd : home, ...(schema && { schema }) };
    const channel = await this.host.connect(structuredClone(request));
    check(equal(request, channel.actual), 'codex_source');
    claimPipes(channel);
    return channel;
  }

  private async open(route: RunRoute, owner: ExecutionOwner | null) {
    validateProfile(this.profile, route);
    const rpc = new Rpc(await this.pipes(route, owner, codexAppServerArguments()));
    try {
      const hello = await rpc.request('initialize', {
        clientInfo: { name: 'local_ai_manage', version: '0.1.0' }, capabilities: { experimentalApi: true },
      });
      check(hello.codexHome === this.profile.home && typeof hello.userAgent === 'string'
        && /^[^\s/]+\/0\.172\.0(?:\s|$)/.test(hello.userAgent), 'codex_version');
      rpc.send({ method: 'initialized' });
      const verified = await identity(rpc, this.profile, !!this.host.verifyProvider);
      if (owner && this.host.verifyProvider) await this.host.verifyProvider(rpc);
      return { rpc, verified };
    } catch (error) { rpc.close(); throw error; }
  }

  async observeIdentity(route: RunRoute): Promise<AccountIdentity> {
    try {
      const { rpc, verified } = await this.open(structuredClone(route), null);
      rpc.close();
      return verified;
    } catch { return { status: 'unknown' }; }
  }

  async observeQuota(route: RunRoute) {
    route = structuredClone(route);
    validateProfile(this.profile, route);
    const connection = await this.open(route, null).catch(() => null);
    if (!connection) return quotas(this.profile, route, {}, this.host.now(), pool => this.host.nextQuotaSequence(pool));
    const { rpc } = connection;
    try {
      const response = await rpc.request('account/rateLimits/read').catch(() => ({}));
      return quotas(this.profile, route, response, this.host.now(), pool => this.host.nextQuotaSequence(pool));
    } finally { rpc.close(); }
  }

  async models(route: RunRoute) {
    const { rpc } = await this.open(structuredClone(route), null);
    try { return await catalog(rpc); } finally { rpc.close(); }
  }

  private proof(route: RunRoute, operation: CapabilityOperation, revision?: number, now = this.host.now(), discovery = false) {
    const { agent, proofs } = this.profile;
    if ((this.binding?.transport ?? 'app-server') !== this.profile.proofTransport) return;
    if (this.binding?.transport === 'exec' && (operation === 'steer' || operation === 'cancel')) return;
    // Preserve the established stop path for an already owned turn. It
    // still requires its own valid runtime proof and owner/turn checks.
    const rows = operation === 'cancel' && !discovery ? proofs
      : uniqueProofs(proofs, agent, route, now, revision);
    return rows.find(p => p.operation === operation && p.status === 'supported' && p.evidence === 'runtime'
      && p.evidenceRef && p.adapterVersion === agent.adapterVersion && p.protocolVersion === agent.protocolVersion
      && p.binaryIdentity === agent.binaryIdentity && sameRoute(p.route, route)
      && (revision === undefined || revision === p.revision)
      && p.observedAt <= now && now < p.validUntil);
  }

  async discover(route: RunRoute): Promise<readonly Capability[]> {
    route = structuredClone(route);
    let models: Map<string, string[]> | undefined;
    try { models = await this.models(route); } catch { /* No usable discovery evidence. */ }
    const now = this.host.now();
    const matches = route.effort && models?.get(route.model)?.includes(route.effort);
    return operations.map((operation): Capability => {
      const proof = this.proof(route, operation, this.binding?.execution.attempt.spec.capabilityRevision, now, true);
      if (matches && proof) return structuredClone(proof);
      const { agent } = this.profile;
      return { operation, route, id: parseId(randomUUID()), revision: agent.revision,
        binaryIdentity: agent.binaryIdentity, adapterVersion: agent.adapterVersion, protocolVersion: agent.protocolVersion,
        observedAt: now, validUntil: now + 30_000, status: !models || matches ? 'unknown' : 'unsupported',
        evidence: 'handshake', evidenceRef: models ? 'codex/model-list' : 'codex/discovery-unavailable' };
    });
  }

  private requireProof(spec: RunSpec, operation: CapabilityOperation, now = this.host.now()) {
    const proof = this.proof(spec.route, operation, spec.capabilityRevision, now);
    check(proof && supports(proof, operation, this.profile.agent, spec, now), 'codex_capability');
  }

  private validate(spec: RunSpec, owner: ExecutionOwner, input: StartInput) {
    const binding = this.binding;
    check(binding && isAbsolute(binding.cwd) && resolve(binding.cwd) === binding.cwd
      && binding.cwd !== '/' && binding.cwd !== this.profile.home && !binding.cwd.startsWith(this.profile.home + '/')
      && !this.profile.home.startsWith(binding.cwd + '/'));
    const { execution, source } = binding;
    const { reservation, attempt, launchIntent } = execution;
    check(execution.task.id === spec.scope.taskId && execution.task.attemptId === attempt.id
      && reservation.taskId === execution.task.id && execution.task.status === 'reserved'
      && (launchIntent === undefined || validLaunchIntent(launchIntent)
        && matchesExecution(launchIntent, execution) && equal(launchIntent, owner))
      && !attempt.effectiveRoute && !attempt.completion
      && !execution.exitEvidence && !execution.launchReports?.length && !execution.exitReports?.length
      && !this.claimed && execution.launchClaimed && !execution.evidenceConflict && spec.version === 1
      && attempt.status === 'launching' && reservation.status === 'launching' && equal(attempt.spec, spec)
      && owner.attemptId === attempt.id && attempt.id === spec.attemptId && reservation.attemptId === attempt.id
      && owner.reservationId === reservation.id && reservation.id === spec.reservationId
      && owner.workerId === reservation.workerId && owner.ownerEpoch === reservation.ownerEpoch
      && owner.fence === reservation.fence && owner.fence === spec.fence && equal(spec.worktree, reservation.worktree)
      && sameRoute(spec.route, reservation.route) && spec.sessionNamespace === this.profile.auth.namespace
      && startInputMatches(spec, input, source), 'codex_binding');
    this.requireProof(spec, 'execute');
    if (input.kind === 'native_resume') {
      this.requireProof(spec, 'native_resume');
      check(source && 'nativeId' in source && equal(resumeSource(execution), source)
        && execution.task.sessionId === source.id && source.createdBy !== attempt.id, 'codex_session');
      parseId(source.id);
      parseId(source.createdBy);
      parseId(source.nativeId);
      return source;
    }
    check(!resumeSource(execution) && (input.kind === 'handoff'
      ? execution.task.checkpointId === input.checkpoint.id && input.checkpoint.id !== binding.checkpointId && input.checkpoint.attemptId !== attempt.id
      : !execution.task.sessionId && !execution.task.checkpointId));
    return { id: parseId<'session'>(randomUUID()), createdBy: spec.attemptId, nativeId: '', revision: 0,
      namespace: spec.sessionNamespace, route: spec.route, worktree: spec.worktree,
      taskId: spec.scope.taskId, status: 'active' as const };
  }

  private ready(spec: RunSpec) {
    const deadline = Math.min(spec.expiresAt, this.binding!.execution.reservation.expiresAt);
    const before = this.host.now();
    check(before < deadline, 'codex_expired');
    this.requireProof(spec, 'execute', before);
    if (spec.intent.kind === 'native_resume') this.requireProof(spec, 'native_resume', before);
    checkedAdmission(this.host.assertCurrent?.());
    // A synchronous lease or durable claim lookup can cross an expiry.
    const now = this.host.now();
    check(before <= now && now < deadline, 'codex_expired');
    this.requireProof(spec, 'execute', now);
    if (spec.intent.kind === 'native_resume') this.requireProof(spec, 'native_resume', now);
    return now;
  }

  async start(spec: RunSpec, owner: ExecutionOwner, value: StartInput) {
    const input = snapshotStartInput(value);
    check(input && this.binding);
    spec = structuredClone(spec);
    owner = structuredClone(owner);
    check(!this.checking, 'codex_binding');
    this.checking = true;
    let session: Session;
    try {
      session = this.validate(spec, owner, input);
      this.ready(spec);
      this.claimed = true;
    } finally { this.checking = false; }
    const { cwd, checkpointId, transport } = this.binding;
    const turn = new Turn(spec, session, checkpointId, this.host, cwd);
    const run = { get events() { return turn.evidence.events; }, completion: turn.evidence.completion,
      replay: (sequence: number) => turn.evidence.replay(sequence) } satisfies AgentRun & { replay(sequence: number): AgentRun['events'] };
    const { route } = spec;
    const { model, effort } = route;
    const prompt = input.kind === 'handoff' ? JSON.stringify([input.prompt, input.checkpoint.remainingWork]) : input.prompt;
    const { rpc } = await this.open(route, owner);
    try {
      check(effort && (await catalog(rpc, this.host.verifyProvider ? model : undefined)).get(model)?.includes(effort),
        'codex_model');
      if (session.nativeId) {
        const saved = object((await rpc.request('thread/read', { threadId: session.nativeId, includeTurns: false })).thread);
        validateThread(saved, spec, cwd);
        check(['notLoaded', 'idle'].includes(token(object(saved.status).type)) && saved.id === session.nativeId, 'codex_session');
      }
      await identity(rpc, this.profile, !!this.host.verifyProvider);
      this.ready(spec);
      const sandbox = spec.stage === 'plan' ? 'read-only' : 'workspace-write';
      if (transport === 'exec') {
        rpc.close();
        const path = this.binding.schemaPath;
        check(path && isAbsolute(path) && resolve(path) === path && path !== cwd && !path.startsWith(cwd + '/'));
        const args = ['exec', '--json', '--output-schema', path, ...policy,
          '-c', 'sandbox_mode=' + JSON.stringify(sandbox), '-c', 'model=' + JSON.stringify(model),
          '-c', 'model_reasoning_effort=' + JSON.stringify(effort),
          ...(session.nativeId ? ['resume', session.nativeId] : []), '-'];
        const pipes = await this.pipes(route, owner, args, outputSchema);
        this.ready(spec);
        const controller = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        const lost = () => turn.finish(false);
        pipes.stdin.on('error', lost);
        const written = new Promise<void>((resolve, reject) => {
          pipes.stdin.end(prompt, (error?: Error | null) => error ? reject(error) : resolve());
        });
        const read = readLines(pipes, frame => {
          turn.exec(frame);
          if (turn.reported) timer = setTimeout(lost, 15_000);
        }, controller.signal).then(() => check(turn.reported));
        void Promise.all([written, read]).then(() => turn.finish(true), lost);
        void run.completion.then(() => { clearTimeout(timer); controller.abort(); });
        return run;
      }
      // Notifications may precede the matching response. Do not accept a turn before requesting one.
      const early: [string, Obj][] = [];
      let requestedTurn = false;
      rpc.notification = (method, params) => {
        check(early.length < 64 && (requestedTurn || (!/^(turn|item)\//.test(method) && method !== 'error')));
        early.push([method, params]);
      };
      const result = await rpc.request(session.nativeId ? 'thread/resume' : 'thread/start', {
        ...(session.nativeId && { threadId: session.nativeId }), cwd, runtimeWorkspaceRoots: [cwd], model, modelProvider: 'openai',
        approvalPolicy: 'never', sandbox, config: { model_reasoning_effort: effort },
      });
      const thread = object(result.thread);
      effective(result, spec, cwd, true);
      validateThread(thread, spec, cwd);
      check(object(thread.status).type === 'idle', 'codex_session');
      turn.bind(thread.id);
      const threadId = token(thread.id);
      for (const [method, params] of early.splice(0)) turn.receive(method, params);
      if (this.host.verifyProvider) await this.host.verifyProvider(rpc);
      await identity(rpc, this.profile, !!this.host.verifyProvider);
      checkedAdmission(this.host.beforeTurn?.());
      this.ready(spec);
      for (const [method, params] of early.splice(0)) turn.receive(method, params);
      requestedTurn = true;
      const reply = await rpc.request('turn/start', { threadId, input: inputText(prompt), model, effort, outputSchema });
      const started = object(reply.turn);
      check(started.status === 'inProgress' && started.error === null && Array.isArray(started.items)
        && !started.items.length && ['full', 'notLoaded', 'summary'].includes(token(started.itemsView)));
      turn.turnId = token(started.id);
      this.active = { rpc, owner, threadId, turn, cancelling: false };
      void rpc.closed.then(clean => turn.finish(clean));
      void run.completion.then(() => { this.active = undefined; rpc.close(); });
      rpc.notification = (method, params) => {
        turn.receive(method, params);
        if (turn.reported) rpc.drain();
      };
      try {
        for (const [method, params] of early) turn.receive(method, params);
        if (turn.reported) rpc.drain();
      } catch { rpc.close(); }
      return run;
    } catch (error) { rpc.close(); throw error; }
  }

  currentTurn(owner: ExecutionOwner) {
    check(this.active && equal(owner, this.active.owner));
    return this.active.turn.turnId;
  }

  async steer(owner: ExecutionOwner, expectedTurnId: string, input: string) {
    const active = this.active;
    check(active && equal(active.owner, owner) && expectedTurnId === active.turn.turnId
      && typeof input === 'string' && Buffer.byteLength(input) <= this.binding!.execution.attempt.spec.maxInputBytes);
    check(!active.cancelling && !active.turn.reported, 'codex_disconnected');
    const spec = this.binding!.execution.attempt.spec;
    this.requireProof(spec, 'steer', this.ready(spec));
    check(!active.cancelling, 'codex_disconnected');
    const reply = await active.rpc.request('turn/steer', { threadId: active.threadId, expectedTurnId, input: inputText(input) });
    if (reply.turnId !== expectedTurnId) {
      active.rpc.close();
      throw new Error('codex_steer');
    }
  }

  async cancel(owner: ExecutionOwner) {
    const active = this.active;
    check(active && equal(active.owner, owner));
    this.requireProof(this.binding!.execution.attempt.spec, 'cancel');
    check(!active.cancelling && !active.turn.reported, 'codex_disconnected');
    active.cancelling = true;
    const ack = await active.rpc.request('turn/interrupt', { threadId: active.threadId, turnId: active.turn.turnId });
    if (Object.keys(ack).length) {
      active.rpc.close();
      throw new Error('codex_interrupt');
    }
  }
}
