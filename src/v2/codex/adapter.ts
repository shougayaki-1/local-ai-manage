import { isDeepStrictEqual as equal } from 'node:util';
import { isAbsolute, resolve, basename, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sameRoute, supports } from '../authority.ts';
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
  nextQuotaSequence(pool: Id<'quotaPool'>): number;
};

const policy = ['-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"',
  '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.network_access=false',
  '-c', 'shell_environment_policy.inherit="none"'];
const operations = ['execute', 'native_resume', 'steer', 'cancel'] as const;
const inputText = (text: string) => [{ type: 'text', text, text_elements: [] }];

export class CodexAdapter implements AgentAdapter {
  private host: CodexHost;
  private profile: Profile;
  private binding?: Binding;
  private claimed = false;
  private active?: { owner: ExecutionOwner; rpc: Rpc; threadId: string; turn: Turn };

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
    const request: Invocation = { argv,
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
    const rpc = new Rpc(await this.pipes(route, owner, ['app-server', '--listen', 'stdio://', ...policy]));
    try {
      const hello = await rpc.request('initialize', {
        clientInfo: { name: 'local_ai_manage', version: '0.1.0' }, capabilities: { experimentalApi: true },
      });
      check(hello.codexHome === this.profile.home && typeof hello.userAgent === 'string'
        && /\/0\.172\.0(?:\s|$)/.test(hello.userAgent), 'codex_version');
      rpc.send({ method: 'initialized' });
      const verified = await identity(rpc, this.profile);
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

  private proof(route: RunRoute, operation: CapabilityOperation, revision?: number) {
    const { agent, proofs } = this.profile;
    if ((this.binding?.transport ?? 'app-server') !== this.profile.proofTransport) return;
    if (this.binding?.transport === 'exec' && (operation === 'steer' || operation === 'cancel')) return;
    return proofs.find(p => p.operation === operation && p.status === 'supported' && p.evidence === 'runtime'
      && p.evidenceRef && p.adapterVersion === agent.adapterVersion && p.protocolVersion === agent.protocolVersion
      && p.binaryIdentity === agent.binaryIdentity && sameRoute(p.route, route)
      && (revision === undefined || revision === p.revision)
      && p.observedAt <= this.host.now() && this.host.now() < p.validUntil);
  }

  async discover(route: RunRoute): Promise<readonly Capability[]> {
    route = structuredClone(route);
    let models: Map<string, string[]> | undefined;
    try { models = await this.models(route); } catch { /* No usable discovery evidence. */ }
    const now = this.host.now();
    const matches = route.effort && models?.get(route.model)?.includes(route.effort);
    return operations.map((operation): Capability => {
      const proof = this.proof(route, operation);
      if (matches && proof) return structuredClone(proof);
      const { agent } = this.profile;
      return { operation, route, id: parseId(randomUUID()), revision: agent.revision,
        binaryIdentity: agent.binaryIdentity, adapterVersion: agent.adapterVersion, protocolVersion: agent.protocolVersion,
        observedAt: now, validUntil: now + 30_000, status: !models || matches ? 'unknown' : 'unsupported',
        evidence: 'handshake', evidenceRef: models ? 'codex/model-list' : 'codex/discovery-unavailable' };
    });
  }

  private requireProof(spec: RunSpec, operation: CapabilityOperation) {
    const proof = this.proof(spec.route, operation, spec.capabilityRevision);
    check(proof && supports(proof, operation, this.profile.agent, spec, this.host.now()), 'codex_capability');
  }

  private validate(spec: RunSpec, owner: ExecutionOwner, input: StartInput) {
    const binding = this.binding;
    check(binding && isAbsolute(binding.cwd) && resolve(binding.cwd) === binding.cwd
      && binding.cwd !== '/' && binding.cwd !== this.profile.home && !binding.cwd.startsWith(this.profile.home + '/')
      && !this.profile.home.startsWith(binding.cwd + '/'));
    const { execution, source } = binding;
    const { reservation, attempt } = execution;
    check(execution.task.id === spec.scope.taskId && execution.task.attemptId === attempt.id
      && reservation.taskId === execution.task.id && execution.task.status === 'reserved'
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
    check(this.host.now() < Math.min(spec.expiresAt, this.binding!.execution.reservation.expiresAt), 'codex_expired');
    this.requireProof(spec, 'execute');
    if (spec.intent.kind === 'native_resume') this.requireProof(spec, 'native_resume');
  }

  async start(spec: RunSpec, owner: ExecutionOwner, value: StartInput) {
    const input = snapshotStartInput(value);
    check(input && this.binding);
    spec = structuredClone(spec);
    owner = structuredClone(owner);
    const session = this.validate(spec, owner, input);
    this.ready(spec);
    this.claimed = true;
    const { cwd, checkpointId, transport } = this.binding;
    const turn = new Turn(spec, session, checkpointId, this.host, cwd);
    const run = { get events() { return turn.evidence.events; }, completion: turn.evidence.completion,
      replay: (sequence: number) => turn.evidence.replay(sequence) } satisfies AgentRun & { replay(sequence: number): AgentRun['events'] };
    const { route } = spec;
    const { model, effort } = route;
    const prompt = input.kind === 'handoff' ? JSON.stringify([input.prompt, input.checkpoint.remainingWork]) : input.prompt;
    const { rpc } = await this.open(route, owner);
    try {
      check(effort && (await catalog(rpc)).get(model)?.includes(effort), 'codex_model');
      if (session.nativeId) {
        const saved = object((await rpc.request('thread/read', { threadId: session.nativeId, includeTurns: false })).thread);
        check(['notLoaded', 'idle'].includes(String(object(saved.status).type)) && saved.id === session.nativeId && saved.cwd === cwd && saved.modelProvider === 'openai', 'codex_session');
      }
      await identity(rpc, this.profile);
      this.ready(spec);
      const sandbox = spec.stage === 'plan' ? 'read-only' : 'workspace-write';
      if (transport === 'exec') {
        rpc.close();
        const path = this.binding.schemaPath;
        check(path && isAbsolute(path) && resolve(path) === path && !path.startsWith(cwd + '/'));
        const args = ['exec', '--json', '--output-schema', path, ...policy,
          '-c', 'sandbox_mode=' + JSON.stringify(sandbox), '-c', 'model=' + JSON.stringify(model),
          '-c', 'model_reasoning_effort=' + JSON.stringify(effort),
          ...(session.nativeId ? ['resume', session.nativeId] : []), '-'];
        const pipes = await this.pipes(route, owner, args, outputSchema);
        this.ready(spec);
        const controller = new AbortController();
        const lost = () => turn.evidence.finish();
        pipes.stdin.once('error', lost);
        void readLines(pipes, frame => turn.exec(frame), controller.signal).then(lost, lost);
        void run.completion.then(() => { controller.abort(); pipes.stdin.off('error', lost); });
        pipes.stdin.end(prompt);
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
        ...(session.nativeId && { threadId: session.nativeId }), cwd, model, modelProvider: 'openai',
        approvalPolicy: 'never', sandbox, config: { model_reasoning_effort: effort },
      });
      const thread = object(result.thread);
      check(result.cwd === cwd && thread.cwd === cwd && thread.modelProvider === 'openai' && result.model === model && result.modelProvider === 'openai'
        && result.reasoningEffort === effort && result.approvalPolicy === 'never' && result.serviceTier === null
        && object(result.sandbox).type === (spec.stage === 'plan' ? 'readOnly' : 'workspaceWrite')
        && object(result.sandbox).networkAccess === false && thread.ephemeral === false, 'codex_effective_route');
      turn.bind(thread.id);
      const threadId = token(thread.id);
      for (const [method, params] of early.splice(0)) turn.receive(method, params);
      await identity(rpc, this.profile);
      this.ready(spec);
      for (const [method, params] of early.splice(0)) turn.receive(method, params);
      requestedTurn = true;
      const reply = await rpc.request('turn/start', { threadId, input: inputText(prompt), model, effort, outputSchema });
      const started = object(reply.turn);
      check(started.status === 'inProgress');
      turn.turnId = token(started.id);
      this.active = { rpc, owner, threadId, turn };
      rpc.disconnected = () => turn.evidence.finish();
      void run.completion.then(() => { this.active = undefined; rpc.close(); });
      rpc.notification = (method, params) => turn.receive(method, params);
      for (const [method, params] of early) turn.receive(method, params);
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
    this.requireProof(this.binding!.execution.attempt.spec, 'steer');
    const reply = await active.rpc.request('turn/steer', { threadId: active.threadId, expectedTurnId, input: inputText(input) });
    check(reply.turnId === expectedTurnId);
  }

  async cancel(owner: ExecutionOwner) {
    const active = this.active;
    check(active && equal(active.owner, owner));
    this.requireProof(this.binding!.execution.attempt.spec, 'cancel');
    const ack = await active.rpc.request('turn/interrupt', { threadId: active.threadId, turnId: active.turn.turnId });
    check(Object.keys(ack).length === 0);
  }
}
