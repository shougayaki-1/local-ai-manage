import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import { isTimestamp, sameRoute } from '../authority.ts';
import type { OfficialCodexAccount } from '../self-host/codex-account.ts';
import type { PinnedPilot } from '../self-host/plan.ts';
import { exactIssue61, restrictedCodex } from '../codex/protocol-version.ts';
import type { DispatchFacts } from '../authority.ts';
import type { Account, AccountIdentity, Agent, AuthProfile, Id, QuotaObservation, RunRoute } from '../model.ts';
import { parseId } from '../model.ts';
import { acceptQuotaObservation } from '../observations.ts';
import type { Clock } from '../ports.ts';

export type ProfileRegistration = Readonly<{
  account: Account;
  agent: Agent;
  profileId: Id<'authProfile'>;
  namespace: string;
  method: 'official_cli' | 'official_browser';
}>;

export type ProfileProbe = Readonly<{
  requestId: string;
  requestedAt: number;
  route: RunRoute;
  agent: Agent;
  credentialRef: string;
  method: ProfileRegistration['method'];
}>;

/** Normalized public evidence only. Never return login output, credentials, paths, or diagnostics. */
export type CredentialReading = Readonly<{
  probe: ProfileProbe;
  isolated: boolean;
  authorization: AuthProfile['status'];
  identity: AccountIdentity;
  observedAt: number;
  validUntil: number;
  model: 'available' | 'unavailable' | 'unknown';
  effort: 'supported' | 'provider_default' | 'unsupported' | 'unknown';
  observations: readonly QuotaObservation[];
}>;

export interface CredentialBackend {
  /** Only an explicit operator connection may invoke the official login UI. */
  login(probe: ProfileProbe): Promise<void>;
  /** Attest the actual managed instance, profile generation, Agent build and requested settings. */
  observe(probe: ProfileProbe): Promise<CredentialReading>;
  /** Synchronous revocation fence; no I/O in admission. False on lost isolation or invalidated evidence. */
  isCurrent(probe: ProfileProbe): boolean;
}

type Remote = Extract<DispatchFacts['backend'], { kind: 'remote' }>;
export type AccountFacts = Pick<Remote, 'account' | 'profile' | 'identity' | 'observations'>
  & Pick<CredentialReading, 'observedAt' | 'validUntil'>;

export type ProfileChange =
  | Readonly<{ kind: 'register'; registration: ProfileRegistration; generation: number }>
  | Readonly<{ kind: 'retire'; profileId: Id<'authProfile'>; generation: number }>;

type Sample = Pick<CredentialReading, 'probe' | 'observedAt' | 'validUntil' | 'model' | 'effort' | 'observations'>;
type State = {
  registration: ProfileRegistration;
  profile: AuthProfile;
  retired: boolean;
  busy: boolean;
  connected: boolean;
  sample?: Sample;
};

function check(value: unknown): asserts value {
  if (!value) throw new Error('account_binding');
}

// Port messages must be plain data. Reject unknown fields, accessors and aliases hidden in prototypes
// before copying anything; diagnostics and credentials must not make it into a snapshot.
function fields(value: object, names: string[]) {
  check(value && typeof value === 'object' && !types.isProxy(value)
    && Object.getPrototypeOf(value) === Object.prototype && Reflect.ownKeys(value).length === names.length);
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    check(descriptor?.enumerable && 'value' in descriptor);
  }
}
function list<T>(values: readonly T[]) {
  check(Array.isArray(values) && !types.isProxy(values) && Object.getPrototypeOf(values) === Array.prototype
    && values.length <= 256 && Reflect.ownKeys(values).length === values.length + 1);
  for (let i = 0; i < values.length; i++) {
    const d = Object.getOwnPropertyDescriptor(values, i);
    check(d?.enumerable && 'value' in d);
  }
}
function label(value: string) {
  check(typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9][a-zA-Z0-9:/@._+-]*$/.test(value));
}
function validateAgent(agent: Agent) {
  fields(agent, ['id', 'kind', 'revision', 'availability', 'adapterVersion', 'protocolVersion', 'binaryIdentity']);
  parseId(agent.id);
  check(isTimestamp(agent.revision) && ['codex', 'claude_code', 'opencode', 'antigravity'].includes(agent.kind)
    && agent.availability === 'available');
  [agent.adapterVersion, agent.protocolVersion, agent.binaryIdentity].forEach(label);
}

function validateRegistration(value: ProfileRegistration) {
  fields(value, ['account', 'agent', 'profileId', 'namespace', 'method']);
  validateAgent(value.agent);
  parseId(value.profileId);
  check(typeof value.namespace === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/.test(value.namespace)
    && (value.method === 'official_cli' || value.method === 'official_browser'));
  const { account } = value;
  fields(account, ['id', 'providerId', 'revision', 'ownership', 'subject', 'billingScope']);
  parseId(account.id);
  parseId(account.providerId);
  check(account.ownership === 'verified' && isTimestamp(account.revision));
  label(account.subject);
  label(account.billingScope);
}

function remote(route: RunRoute) {
  fields(route, ['agentId', 'providerId', 'model', 'effort', 'backend']);
  const { backend } = route;
  fields(backend, ['kind', 'profile', 'quotaPoolIds', 'spend']);
  check(backend.kind === 'remote' && (backend.spend === 'included_only' || backend.spend === 'explicit_budget'));
  fields(backend.profile, ['accountId', 'profileId', 'namespace', 'generation']);
  label(route.model);
  if (route.effort !== null) label(route.effort);
  list(backend.quotaPoolIds);
  check(backend.quotaPoolIds.length && new Set(backend.quotaPoolIds).size === backend.quotaPoolIds.length);
  backend.quotaPoolIds.forEach(id => parseId(id));
  return backend;
}

function validateReading(value: CredentialReading, probe: ProfileProbe, now: number) {
  fields(value, ['probe', 'authorization', 'identity', 'isolated', 'model', 'effort',
    'observations', 'observedAt', 'validUntil']);
  fields(value.probe, ['requestId', 'requestedAt', 'route', 'agent', 'credentialRef', 'method']);
  validateAgent(value.probe.agent);
  remote(value.probe.route);
  check(isDeepStrictEqual(value.probe, probe) && value.isolated === true
    && isTimestamp(value.observedAt) && isTimestamp(value.validUntil)
    && probe.requestedAt <= value.observedAt && value.observedAt <= now && now < value.validUntil);
  check(['authorized', 'expired', 'denied', 'unknown'].includes(value.authorization));
  const identity = value.identity;
  check(identity && !types.isProxy(identity));
  if (Object.getOwnPropertyDescriptor(identity, 'status')?.value === 'verified') {
    fields(identity, ['status', 'providerId', 'subject', 'billingScope']);
  } else {
    fields(identity, ['status']);
    check(identity.status === 'unknown' || identity.status === 'unavailable');
  }
}

function validatedSample(value: CredentialReading, probe: ProfileProbe, now: number): Sample {
  const route = remote(probe.route);
  check(['available', 'unavailable', 'unknown'].includes(value.model)
    && ['supported', 'provider_default', 'unsupported', 'unknown'].includes(value.effort));
  list(value.observations);
  const seen = new Set<Id<'quotaPool'>>();
  for (const item of value.observations) {
    const keys = ['poolId', 'topologyRevision', 'sequence', 'observedAt', 'validUntil', 'status'];
    if (item && !types.isProxy(item) && Object.getOwnPropertyDescriptor(item, 'status')?.value === 'limited') {
      keys.push('resetsAt');
    }
    fields(item, keys);
    check(route.quotaPoolIds.includes(item.poolId) && !seen.has(item.poolId)
      && isTimestamp(item.topologyRevision) && acceptQuotaObservation(null, item, now) === item
      && ['available', 'unavailable', 'unknown', 'limited'].includes(item.status)
      && (item.status !== 'limited' || item.resetsAt === null || isTimestamp(item.resetsAt)));
    seen.add(item.poolId);
  }
  // Retain only scoped enum values and typed quota evidence; never the backend's raw response.
  const { model, effort, observedAt, validUntil } = value;
  return { probe, model, effort, observations: structuredClone(value.observations), observedAt,
    validUntil: Math.min(validUntil, observedAt + 30_000) };
}

function verifiedIdentity(account: Account) {
  return { status: 'verified' as const, providerId: account.providerId,
    subject: account.subject, billingScope: account.billingScope };
}

/** Single-writer profile catalog. Only normalized registrations and retirements are replayable. */
export class AccountManager {
  readonly #backend: CredentialBackend;
  readonly #clock: Clock;
  readonly #states = new Map<Id<'authProfile'>, State>();
  readonly #history: ProfileChange[] = [];
  #watermark = 0;

  constructor(backend: CredentialBackend, clock: Clock, history: readonly ProfileChange[] = []) {
    this.#backend = backend;
    this.#clock = clock;
    for (const change of history) {
      if (change.kind === 'retire') this.invalidate(change.profileId, change.generation);
      else {
        check(change.kind === 'register');
        this.#install(change.registration, change.generation);
      }
    }
  }

  /** Internal configuration journal, not a GUI projection. No observation ever restores authorization. */
  history(): readonly ProfileChange[] { return structuredClone(this.#history); }

  register(value: ProfileRegistration): AuthProfile { return this.#install(value, 1); }

  replace(value: ProfileRegistration, expectedGeneration: number): AuthProfile {
    check(Number.isSafeInteger(expectedGeneration) && expectedGeneration > 0);
    return this.#install(value, expectedGeneration + 1);
  }

  #install(value: ProfileRegistration, generation: number) {
    validateRegistration(value);
    const { account, agent, namespace, profileId } = value;
    const old = this.#states.get(profileId);
    check(Number.isSafeInteger(generation) && generation === (old?.profile.generation ?? 0) + 1);
    for (const change of this.#history) {
      if (change.kind !== 'register') continue;
      const previous = change.registration.account;
      check(namespace !== change.registration.namespace);
      // Never rebind an Account UUID or invent a second UUID for the same contract identity.
      check(account.id === previous.id ? isDeepStrictEqual(account, previous)
        : !isDeepStrictEqual(verifiedIdentity(account), verifiedIdentity(previous)));
    }
    const profile: AuthProfile = { id: profileId, agentId: agent.id, accountId: account.id, namespace,
      credentialRef: 'managed:' + profileId + ':' + generation, generation,
      revision: (old?.profile.revision ?? 0) + 1, status: 'unknown' };
    const registration = structuredClone(value);
    this.#history.push({ kind: 'register', registration, generation });
    this.#states.set(profileId, { registration, profile, busy: false, connected: false, retired: false });
    return { ...profile };
  }

  #set(state: State, status: AuthProfile['status'], sample?: Sample) {
    state.profile = { ...state.profile, revision: state.profile.revision + 1, status };
    state.sample = sample;
  }

  /** Permanent retirement. An explicit replacement must use a fresh namespace and generation. */
  invalidate(profileId: Id<'authProfile'>, expectedGeneration: number) {
    const state = this.#states.get(profileId);
    check(state && state.profile.generation === expectedGeneration);
    if (state.retired) return;
    this.#history.push({ kind: 'retire', profileId, generation: expectedGeneration });
    state.retired = true;
    state.connected = false;
    this.#set(state, 'denied');
  }

  #lookup(route: RunRoute, agent: Agent) {
    validateAgent(agent);
    const { profile } = remote(route);
    const state = this.#states.get(profile.profileId);
    check(state && !state.retired && !state.busy && isDeepStrictEqual(agent, state.registration.agent)
      && agent.id === route.agentId && state.registration.account.providerId === route.providerId
      && state.profile.accountId === profile.accountId && state.profile.namespace === profile.namespace
      && state.profile.generation === profile.generation);
    return state;
  }

  #now() {
    const time = this.#clock.now();
    check(isTimestamp(time) && time >= this.#watermark);
    this.#watermark = time;
    return time;
  }

  connect(route: RunRoute, agent: Agent) { return this.#read(route, agent, true); }
  refresh(route: RunRoute, agent: Agent) { return this.#read(route, agent, false); }

  async #read(route: RunRoute, agent: Agent, login: boolean): Promise<AuthProfile> {
    const state = this.#lookup(route, agent);
    const { profile, registration } = state;
    check(login !== state.connected);
    const probe: ProfileProbe = { requestId: randomUUID(), requestedAt: this.#now(),
      route: structuredClone(route), agent: structuredClone(agent),
      credentialRef: profile.credentialRef, method: registration.method };
    const current = () => this.#states.get(profile.id) === state && !state.retired;
    state.busy = true;
    this.#set(state, 'unknown'); // Never fall back to the old sample on failure or while awaiting I/O.
    try {
      if (login) await this.#backend.login(structuredClone(probe));
      check(current());
      const reading = await this.#backend.observe(structuredClone(probe));
      const now = this.#now();
      validateReading(reading, probe, now);
      check(current());
      if ((reading.identity.status === 'verified' || reading.authorization === 'authorized')
        && !isDeepStrictEqual(reading.identity, verifiedIdentity(registration.account))) {
        // Drift is terminal for this generation, even alongside an expiry or malformed quota report.
        this.invalidate(profile.id, profile.generation);
      } else if (reading.authorization !== 'authorized') {
        state.connected = false;
        this.#set(state, reading.authorization);
      } else {
        const sample = validatedSample(reading, probe, now);
        check(this.#backend.isCurrent(structuredClone(probe)) === true && this.#now() < sample.validUntil && current());
        state.connected = true;
        this.#set(state, 'authorized', sample);
      }
    } catch {
      // Backend exceptions may contain account-specific diagnostics. Never chain or return them.
      if (current()) this.#set(state, 'unknown');
    } finally {
      state.busy = false;
    }
    check(this.#states.get(profile.id) === state);
    return { ...state.profile };
  }

  /** Internal status only. The projection is not an authorization token. */
  snapshot(profileId: Id<'authProfile'>) {
    const state = this.#states.get(profileId);
    check(state);
    const { sample } = state;
    if (sample) {
      let current = false;
      try {
        current = this.#backend.isCurrent(structuredClone(sample.probe)) === true && this.#now() < sample.validUntil;
      } catch { /* Fail closed. */ }
      check(this.#states.get(profileId) === state && state.sample === sample);
      if (!current) this.#set(state, 'unknown');
    }
    return structuredClone({ profile: state.profile, sample: state.sample ?? null });
  }

  /** Read synchronously on EACH admission/launch check; #34 still owns every pool and spend decision. */
  forDispatch(route: RunRoute, agent: Agent): AccountFacts {
    check(!restrictedCodex(agent));
    return this.#facts(route, agent);
  }

  /** No generic/diagnostic read may supply the pilot's scoped sample. */
  forIssue61(pilot: PinnedPilot, agent: Agent, issuer: OfficialCodexAccount): AccountFacts {
    const route = pilot.plan.spec.route;
    check(this.#backend === issuer && exactIssue61(pilot, agent, route) && issuer.matchesIssue61(pilot.key) === true);
    return this.#facts(route, agent);
  }

  #facts(route: RunRoute, agent: Agent): AccountFacts {
    const state = this.#lookup(route, agent);
    const { profile, sample } = this.snapshot(state.profile.id);
    check(this.#lookup(route, agent) === state && profile.status === 'authorized' && sample && sameRoute(route, sample.probe.route)
      && sample.model === 'available' && sample.effort === (route.effort === null ? 'provider_default' : 'supported'));
    const { account } = state.registration;
    return { account: { ...account }, profile, identity: verifiedIdentity(account),
      observations: sample.observations, observedAt: sample.observedAt, validUntil: sample.validUntil };
  }
}
