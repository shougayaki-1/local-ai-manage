import { spawn } from 'node:child_process';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { AccountManager, CredentialBackend, CredentialReading, ProfileProbe } from '../account-manager/index.ts';
import { isTimestamp } from '../authority.ts';
import { CodexAdapter, codexAppServerArguments, type CodexHost, type Invocation } from '../codex/adapter.ts';
import { catalog, identity, quotas, validateProfileBinding, type Profile } from '../codex/profile.ts';
import { codexVersionMatches, exactIssue61, pinnedCodexObservation, restrictedCodex } from '../codex/protocol-version.ts';
import { pinPilot, type PinnedPilot } from './plan.ts';
import { Rpc, check, claimPipes, object, token, type Pipes } from '../codex/stdio.ts';
import { matchesExecution, validLaunchIntent, type LaunchIntent } from '../launch-intent.ts';
import type { Execution } from '../lifecycle.ts';
import { parseId, type ExecutionOwner, type Id, type RunRoute, type RunSpec } from '../model.ts';
import { snapshotStartInput } from '../observations.ts';
import type { StartInput } from '../ports.ts';
import { verifyBinary, verifyHome } from './codex-files.ts';
import { glossaryPrompt } from './scope.ts';

// A positive or unavailable credits reading cannot stand in for independent
// provider-side enforcement. This current zero check is an additional veto,
// only on the special opt-in authorization; there is no inference from the %.
function creditsZero(value: unknown) {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return c.hasCredits === false && c.unlimited === false
    && typeof c.balance === 'string' && /^0(?:\.0+)?$/.test(c.balance);
}

type Launch = { cwd: string; spec: RunSpec; owner: ExecutionOwner; pilot?: PinnedPilot };
type Permission = (invocation: Invocation) => boolean;

/** Construct the expected invocation from the private, operator-pinned profile. Not evidence of a spawn. */
export function codexInvocation(profile: Profile, route: RunRoute, launch?: Launch): Invocation {
  validateProfileBinding(profile, route, launch ? 'execute' : 'observe', launch?.pilot);
  const { auth, agent, account, loginSessionId, home, windows } = profile;
  check(token(account.subject) && token(account.billingScope) && profile.proofTransport === 'app-server' && /^sha256:[0-9a-f]{64}$/.test(agent.binaryIdentity)
    && isAbsolute(home) && resolve(home) === home && basename(dirname(home)) === parseId(auth.id)
    && Number.isSafeInteger(auth.generation) && auth.generation > 0 && basename(home) === String(auth.generation)
    && auth.credentialRef === 'managed:' + auth.id + ':' + auth.generation
    && (auth.status === 'authorized' || (!launch && auth.status === 'unknown')), 'codex_profile');
  check(route.backend.kind === 'remote' && windows.length > 0 && windows.length === route.backend.quotaPoolIds.length
    && new Set(route.backend.quotaPoolIds).size === windows.length
    && new Set(windows.map(w => token(w.limitId) + ':' + w.slot)).size === windows.length
    && !/^(default|auto|latest)$/i.test(token(route.model))
    && !/^(default|auto)$/i.test(token(route.effort)), 'codex_route');
  for (const pool of route.backend.quotaPoolIds) {
    const w = windows.find(window => window.poolId === pool);
    check(w && (w.slot === 'primary' || w.slot === 'secondary') && Number.isSafeInteger(w.minutes)
      && w.minutes > 0 && isTimestamp(w.topologyRevision), 'codex_quota_binding');
  }
  if (launch) {
    const { cwd, spec, owner, pilot } = launch;
    if (restrictedCodex(agent)) {
      const intent = owner as LaunchIntent;
      check(exactIssue61(pilot, agent, route) && equal(pilot.plan.spec, spec)
        && validLaunchIntent(intent) && intent.repositoryId === pilot.plan.repositoryId
        && intent.taskId === spec.scope.taskId && intent.ownerEpoch === pilot.policy.repositories[0]?.ownerEpoch
        && equal(intent.worktree, spec.worktree), 'codex_scope');
    }
    check(isAbsolute(cwd) && resolve(cwd) === cwd && cwd !== '/' && cwd !== home
      && !cwd.startsWith(home + '/') && !home.startsWith(cwd + '/')
      && equal(route, spec.route) && spec.intent.kind === 'fresh' && spec.stage === 'implement'
      && spec.sessionNamespace === auth.namespace && spec.attemptId === owner.attemptId
      && spec.reservationId === owner.reservationId && spec.fence === owner.fence, 'codex_binding');
  }
  return structuredClone({
    purpose: launch ? 'execute' : 'observe', argv: codexAppServerArguments(), env: { CODEX_HOME: home },
    binaryIdentity: agent.binaryIdentity, version: agent.protocolVersion, route, cwd: launch?.cwd ?? home,
    owner: launch?.owner ?? null, spec: launch?.spec ?? null,
    isolation: { loginSessionId, subject: account.subject, billingScope: account.billingScope, includedOnly: true },
  } as const);
}

export type ObservationChannel = Pipes & {
  actual: Invocation;
  closed: Promise<boolean>;
  abort(): void;
};

export type CodexObservationHost = Pick<CodexHost, 'now' | 'nextQuotaSequence'> & {
  binary: string;
  /** Exact, revocable approval for observation only. Not a dispatch or billing decision. */
  permitted: Permission;
  /** Tests inject a synthetic transport. The local path below never runs at import or registration. */
  open?(invocation: Invocation): Promise<ObservationChannel>;
};

// Kept private so a caller cannot use an observation approval to send arbitrary RPCs.
function observeLocal(binary: string, profile: Profile, route: RunRoute, assertCurrent: () => void): ObservationChannel {
  const actual = codexInvocation(profile, route);
  check(!binary.startsWith(actual.cwd + '/'), 'codex_binary_unverified');
  verifyBinary(binary, actual.binaryIdentity);
  verifyHome(actual.cwd);
  assertCurrent();
  const child = spawn(binary, actual.argv, { cwd: actual.cwd, env: actual.env, shell: false,
    stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise<boolean>(done => {
    child.once('error', () => done(false));
    child.once('close', (code, signal) => done(code === 0 && signal === null));
  });
  const abort = () => {
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  const timer = setTimeout(abort, 30_000);
  void closed.then(() => clearTimeout(timer));
  return { stdin: child.stdin, stdout: child.stdout, actual, closed, abort };
}

async function provider(rpc: Rpc) {
  const providers = await rpc.request('modelProvider/list');
  check(providers.defaultProviderId === 'openai' && Array.isArray(providers.data), 'codex_provider');
  const openai = providers.data.filter(p => object(p).id === 'openai');
  check(openai.length === 1 && object(openai[0]).baseUrl === null
    && object(object(openai[0]).settings).type === 'openai', 'codex_provider');
}

// No status or percentage is a unit count. The Scheduler still needs independently
// established capacity and a zero-cost policy for every pool on the selected route.
async function readWindows(rpc: Rpc, profile: Profile, route: RunRoute, at: number, next: CodexHost['nextQuotaSequence'],
  rejectNonzeroCredits = false, threadId?: string) {
  const response = await rpc.request('account/rateLimits/read',
    { supportsLunaReserve: false, excludeResetCreditDetails: true, ...(threadId && { threadId }) });
  check(response.accountId === profile.account.billingScope, 'codex_quota_scope');
  const mirror = object(response.rateLimits);
  if (pinnedCodexObservation(profile.agent) && rejectNonzeroCredits) {
    // Unknown or contradictory global vs selected bucket cannot establish
    // current clear status. individualLimit.unit is NOT an available run count.
    check(mirror.limitId === 'codex' && (response.rateLimitsByLimitId == null
      || equal(mirror, object(response.rateLimitsByLimitId).codex)), 'codex_quota_scope');
  }
  let noCurrentCredits = creditsZero(mirror.credits);
  const observations = quotas(profile, route, response, at, next).map(item => {
    if (item.status !== 'available') {
      noCurrentCredits = false;
      return item;
    }
    const window = profile.windows.find(w => w.poolId === item.poolId)!;
    const bucket = object(response.rateLimitsByLimitId == null ? response.rateLimits
      : object(response.rateLimitsByLimitId)[window.limitId]);
    const zero = creditsZero(mirror.credits) && creditsZero(bucket.credits);
    noCurrentCredits &&= zero;
    if (rejectNonzeroCredits && !zero) {
      return { ...item, status: 'unknown' as const };
    }
    // An official ordinary use window in this same selected bucket can veto a
    // turn even when it is not the adapter's selected reporting slot. Missing
    // optional mirrors are not additional spend or usable pool capacity.
    for (const slot of ['primary', 'secondary']) {
      const value = bucket[slot];
      if (value == null) continue;
      const reported = object(value);
      const used = reported.usedPercent, reset = reported.resetsAt, minutes = reported.windowDurationMins;
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used >= 100
        || typeof reset !== 'number' || !Number.isSafeInteger(reset * 1000) || reset * 1000 <= at
        || typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0)
        return { ...item, status: 'unknown' as const };
    }
    if (mirror.limitId === window.limitId && (!equal(mirror[window.slot], bucket[window.slot])
      || mirror.spendControlReached !== bucket.spendControlReached
      || mirror.rateLimitReachedType !== bucket.rateLimitReachedType)) return { ...item, status: 'unknown' as const };
    const reset = object(bucket[window.slot]).resetsAt;
    const until = typeof reset === 'number' && Number.isSafeInteger(reset) ? reset * 1000 : NaN;
    if (bucket.spendControlReached !== false || !Number.isSafeInteger(until) || until <= at) {
      return { ...item, status: 'unknown' as const };
    }
    return { ...item, validUntil: Math.min(item.validUntil, until) };
  });
  return { observations, noCurrentCredits };
}

/** Observe a single already-authorized CLI profile. Never request login, forced refresh or switching. */
export class OfficialCodexAccount implements CredentialBackend {
  readonly #profile: Profile;
  readonly #route: RunRoute;
  readonly #host: CodexObservationHost;
  #latest?: { probe: ProfileProbe; validUntil: number; noCurrentCredits: boolean };
  readonly #pilot?: PinnedPilot;
  #diagnostic?: { probe: ProfileProbe; validUntil: number; modelListed: boolean; effortListed: boolean };
  #busy = false;
  #revoked = false;

  constructor(profile: Profile, route: RunRoute, host: CodexObservationHost, pilot?: PinnedPilot) {
    this.#profile = structuredClone(profile);
    this.#route = structuredClone(route);
    this.#host = host;
    codexInvocation(this.#profile, this.#route);
    if (pilot) {
      check(exactIssue61(pilot, this.#profile.agent, this.#route)
        && this.#profile.account.billingScope === pilot.policy.quota?.budgets[0]?.billingScope
        && this.#profile.windows.length === 2 && this.#profile.windows.every(w =>
          w.limitId === 'codex' && pilot.policy.quota?.pools.some(p => p.id === w.poolId
            && p.status === 'verified' && p.revision === w.topologyRevision
            && (p.window === 'short' ? w.slot === 'primary' && w.minutes === 300
              : p.window === 'week' && w.slot === 'secondary' && w.minutes === 10080))), 'codex_scope');
      this.#pilot = pinPilot(pilot.plan, pilot.policy);
    }
  }

  matchesIssue61(key: string): boolean {
    return !!this.#pilot && this.#pilot.key === key && this.#latest?.noCurrentCredits === true
      && this.isCurrent(this.#latest.probe);
  }

  // This projection is NOT a dispatch sample. No quotas, identity or grant.
  diagnosticStatus(probe: ProfileProbe) {
    try {
      this.#permit(probe);
      const status = this.#diagnostic;
      if (!this.#busy && status && equal(status.probe, probe) && this.#host.now() < status.validUntil) {
        return { modelListed: status.modelListed, effortListed: status.effortListed, expiresAt: status.validUntil };
      }
    } catch { /* Invalidated. */ }
    return null;
  }

  #permit(probe: ProfileProbe) {
    const { auth, agent } = this.#profile;
    const request = codexInvocation(this.#profile, this.#route);
    const now = this.#host.now();
    check(!this.#revoked && equal(probe, { requestId: parseId(probe.requestId), requestedAt: probe.requestedAt,
      method: 'official_cli', agent, credentialRef: auth.credentialRef, route: this.#route })
      && isTimestamp(probe.requestedAt) && isTimestamp(now) && probe.requestedAt <= now
      && now < probe.requestedAt + 30_000 && this.#host.permitted(request) === true, 'codex_observation_denied');
  }

  // AccountManager.connect calls this hook explicitly. It authorises observation of
  // an existing official session, never a login flow, browser interaction or credential write.
  async login(probe: ProfileProbe) {
    try { this.#permit(probe); } catch { throw new Error('codex_observation_denied'); }
  }

  isCurrent(probe: ProfileProbe) {
    try {
      this.#permit(probe);
      return !this.#busy && !!this.#latest && equal(this.#latest.probe, probe) && this.#host.now() < this.#latest.validUntil;
    } catch { return false; }
  }

  /** Bind the issuing observer, not just the public identity and pool IDs. A different
   * home, login session or mapping cannot borrow a valid AccountManager sample. */
  assertObserved(manager: AccountManager, profile: Profile, route: RunRoute, requireZeroCredits = false) {
    const { sample, profile: current } = manager.snapshot(profile.auth.id);
    const expected = this.#profile;
    check(sample && this.isCurrent(sample.probe) && equal(current, profile.auth)
      && (!requireZeroCredits || this.#latest?.noCurrentCredits === true)
      && equal(this.#route, route) && equal(expected.agent, profile.agent) && equal(expected.account, profile.account)
      && expected.home === profile.home && expected.loginSessionId === profile.loginSessionId
      && expected.proofTransport === profile.proofTransport && equal(expected.windows, profile.windows),
    'codex_observation_mismatch');
  }

  async observe(probe: ProfileProbe): Promise<CredentialReading> {
    check(!this.#busy, 'codex_observation_pending');
    this.#busy = true;
    this.#latest = undefined;
    this.#diagnostic = undefined;
    let channel: ObservationChannel | undefined;
    let rpc: Rpc | undefined;
    try {
      probe = structuredClone(probe);
      const { requestedAt: observedAt, route } = probe;
      const profile = this.#profile;
      const assertCurrent = () => this.#permit(probe);
      assertCurrent();
      const request = codexInvocation(profile, route);
      channel = this.#host.open ? await this.#host.open(structuredClone(request))
        : observeLocal(this.#host.binary, profile, route, assertCurrent);
      check(equal(channel.actual, request), 'codex_source');
      claimPipes(channel);
      rpc = new Rpc(channel);
      assertCurrent();
      const hello = await rpc.request('initialize', {
        clientInfo: { name: 'local_ai_manage', version: '0.1.0' }, capabilities: { experimentalApi: true },
      });
      check(hello.codexHome === profile.home && codexVersionMatches(hello.userAgent, request.version), 'codex_version');
      rpc.send({ method: 'initialized' });
      assertCurrent();
      await identity(rpc, profile, true);
      assertCurrent();
      await provider(rpc);
      assertCurrent();
      const efforts = (await catalog(rpc, route.model)).get(route.model);
      assertCurrent();
      const diagnostic = pinnedCodexObservation(profile.agent) && !this.#pilot;
      let sequence = 0;
      const { observations, noCurrentCredits } = await readWindows(rpc, profile, route, observedAt,
        pool => diagnostic ? ++sequence : this.#host.nextQuotaSequence(pool), !!this.#pilot);
      assertCurrent();
      const verified = await identity(rpc, profile, true);
      rpc.drain();
      check(await rpc.closed && (await channel.closed) === true, 'codex_observation_lost');
      assertCurrent();
      const validUntil = Math.min(...observations.map(x => x.validUntil));
      check(this.#host.now() < validUntil);
      if (diagnostic) {
        this.#diagnostic = { probe: structuredClone(probe), validUntil,
          modelListed: Array.isArray(efforts), effortListed: efforts?.includes(route.effort!) === true };
        return { probe, identity: { status: 'unknown' }, authorization: 'unknown', isolated: true,
          observations: [], observedAt, validUntil, model: 'unknown', effort: 'unknown' };
      }
      this.#latest = { probe: structuredClone(probe), validUntil, noCurrentCredits };
      return { probe, identity: verified, authorization: 'authorized', isolated: true, observations,
        observedAt, validUntil, model: efforts ? 'available' : 'unavailable',
        effort: efforts?.includes(route.effort!) ? 'supported' : 'unsupported' };
    } catch (error) {
      rpc?.close();
      try { channel?.abort(); } catch { /* Never propagate a transport diagnostic. */ }
      if (error instanceof Error && error.message === 'codex_auth_drift') this.#revoked = true;
      throw new Error('codex_observation_unavailable');
    } finally { this.#busy = false; }
  }
}

export type CodexRunRequest = {
  profile: Profile;
  execution: Execution;
  owner: LaunchIntent;
  cwd: string;
  checkpointId: Id<'checkpoint'>;
  input: StartInput;
  accountManager: AccountManager;
  credential: OfficialCodexAccount;
  host: Pick<CodexHost, 'connect' | 'now' | 'beforeTurn'> & { assertCurrent(): void };
  /** Must independently check exact approved scope, live lease, zero cost and durable launch claim. */
  permitted: Permission;
  /** The exact, separate native helper does not rely on an advertised credit
   * count. These readings add conservative early and final vetoes only. */
  issue61LocalAttempt?: true;
  /** Supplied by the trusted Mac Worker, never by an HTTP request. */
  pilot?: PinnedPilot;
};

/** Only the Supervisor's one-shot, already-claimed Worker can attach the execution pipe. */
export async function createCodexRun(request: CodexRunRequest) {
  const { host, credential, accountManager, permitted } = request;
  const { execution, profile, owner, cwd, checkpointId } = structuredClone({
    execution: request.execution, profile: request.profile, owner: request.owner,
    cwd: request.cwd, checkpointId: request.checkpointId,
  });
  const input = snapshotStartInput(request.input);
  check(input?.kind === 'fresh' && input.prompt === glossaryPrompt && validLaunchIntent(owner)
    && equal(execution.launchIntent, owner) && matchesExecution(owner, execution), 'codex_scope');
  const { spec } = execution.attempt;
  const { route } = spec;
  const pilot = request.pilot && structuredClone(request.pilot);
  const restricted = restrictedCodex(profile.agent);
  const oneShot = request.issue61LocalAttempt === true;
  if (restricted) {
    check(oneShot && exactIssue61(pilot, profile.agent, route)
      && credential.matchesIssue61(pilot.key) && typeof host.beforeTurn === 'function'
      && equal(spec, pilot.plan.spec) && equal(input, pilot.ticket.input), 'codex_scope');
  }
  const dispatchFacts = () => restricted
    ? accountManager.forIssue61(pilot!, profile.agent, credential) : accountManager.forDispatch(route, profile.agent);
  const expected = codexInvocation(profile, route, { cwd, spec, owner, pilot });
  credential.assertObserved(accountManager, profile, route, oneShot);
  const evidence = dispatchFacts();
  check(equal(evidence.account, profile.account) && equal(evidence.profile, profile.auth)
    && evidence.observations.length === profile.windows.length
    && evidence.observations.every(o => o.status === 'available'
      && profile.windows.some(w => w.poolId === o.poolId && w.topologyRevision === o.topologyRevision)),
  'codex_evidence');

  let bound = false;
  let freshUntil = evidence.validUntil;
  const assertCurrent = () => {
    credential.assertObserved(accountManager, profile, route, oneShot);
    check(permitted(structuredClone(expected)) === true && equal(dispatchFacts(), evidence)
      && host.now() < freshUntil, 'codex_lease');
    check(host.assertCurrent() === undefined, 'codex_lease');
  };
  const bridge: CodexHost = {
    now: () => host.now(),
    nextQuotaSequence: () => { throw new Error('codex_observation_only'); },
    assertCurrent,
    beforeTurn() { check(host.beforeTurn?.() === undefined, 'codex_lease'); },
    async connect(actual) {
      check(!bound && equal(actual, expected), 'codex_source');
      bound = true;
      assertCurrent();
      const pipes = await host.connect(structuredClone(expected));
      assertCurrent();
      return pipes;
    },
    async verifyProvider(rpc, threadId) {
      assertCurrent();
      await provider(rpc);
      assertCurrent();
      // Re-read only to veto a launch. Never refill or reserve capacity from this check.
      const { observations: current } = await readWindows(rpc, profile, route, host.now(),
        pool => evidence.observations.find(observation => observation.poolId === pool)!.sequence,
        oneShot, restricted ? threadId : undefined);
      check(current.every(item => item.status === 'available'), 'codex_capacity_unknown');
      freshUntil = Math.min(freshUntil, ...current.map(item => item.validUntil));
      assertCurrent();
    },
  };
  try {
    const adapter = new CodexAdapter(bridge, profile, { execution, cwd, checkpointId, transport: 'app-server',
      ...(restricted && { pilot }) });
    return await adapter.start(spec, owner, input);
  } catch (error) {
    if (error instanceof Error && error.message === 'codex_auth_drift') {
      try { accountManager.invalidate(profile.auth.id, profile.auth.generation); } catch { /* Already retired. */ }
    }
    // A lost reply is never a retry permit; the Supervisor must reconcile this exact Worker.
    throw new Error('codex_dispatch_unconfirmed');
  }
}
