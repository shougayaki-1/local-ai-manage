import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/v2/account-manager/index.ts';
import type { CredentialReading, ProfileProbe, ProfileRegistration } from '../src/v2/account-manager/index.ts';
import { deferred, FakeClock } from '../src/v2/fakes.ts';
import { launchBlock } from '../src/v2/authority.ts';
import { startOwnedExecution } from '../src/v2/execution-ownership/coordinator.ts';
import type { RunRoute } from '../src/v2/model.ts';
import { fakeAccounts } from './fixtures/account-manager.ts';
import { id, ownedFixture } from './fixtures/owned.ts';

function fixture(t: TestContext) {
  const owned = ownedFixture(t);
  const { goodFacts: facts } = owned;
  const { approvedRoute: route, backend: remote, agent } = facts;
  assert.ok(remote.kind === 'remote' && route.backend.kind === 'remote');
  const clock = new FakeClock(facts.now);
  const accounts = fakeAccounts(facts, clock);
  const { manager, backend, registration } = accounts;
  const profile = registration.profileId;
  const connect = () => manager.connect(route, agent);
  const refresh = () => manager.refresh(route, agent);
  const dispatch = () => manager.forDispatch(route, agent);
  const respond = (response: (probe: ProfileProbe) => CredentialReading | Promise<CredentialReading>) =>
    backend.responses.set(profile, response);
  return { ...accounts, owned, facts, agent, route, remote, binding: route.backend, clock, profile,
    connect, refresh, dispatch, respond };
}

test('login is explicit; snapshots are detached; current evidence projects only the Account part of DispatchFacts', async t => {
  const { manager, backend, profile, refresh, connect, dispatch, facts, remote, owned } = fixture(t);
  assert.equal(manager.snapshot(profile).profile.status, 'unknown');
  await assert.rejects(refresh(), /account_binding/);
  assert.throws(dispatch, /account_binding/);
  assert.equal((await connect()).status, 'authorized');
  await assert.rejects(connect(), /account_binding/);
  assert.equal((await refresh()).status, 'authorized');
  assert.equal(backend.logins.length, 1);
  assert.equal(backend.reads.length, 2);
  const output = dispatch();
  assert.deepEqual(output.identity, remote.identity);
  assert.deepEqual(output.observations, remote.observations);
  assert.ok(!('spendAuthorized' in output || 'pools' in output));
  assert.equal(launchBlock(owned.execution.task, owned.execution.attempt, owned.execution.reservation,
    { ...facts, backend: { ...remote, ...output } }), null);
  Object.assign(output.profile, { generation: 8 });
  Object.assign(output.account, { subject: 'other' });
  Object.assign(output.observations[0]!, { status: 'unknown' });
  assert.deepEqual(dispatch().account, remote.account);
  assert.deepEqual(dispatch().observations, remote.observations);
  assert.equal(dispatch().profile.generation, 1);
});

test('concurrent accounts at the same provider never auto-switch; a shared pool does not grant identity', async t => {
  const { manager, registration, binding, agent, route, backend, connect, dispatch, read } = fixture(t);
  const second = { ...registration, account: { ...registration.account, id: id<'account'>(99), subject: 'second' },
    namespace: 'other', profileId: id<'authProfile'>(100) };
  manager.register(second);
  const other = { ...route, backend: { ...binding, profile: { ...binding.profile, accountId: second.account.id,
    profileId: second.profileId, namespace: second.namespace } } };
  backend.responses.set(second.profileId, probe => ({ ...read(probe), identity: {
    status: 'verified', providerId: route.providerId, subject: 'second', billingScope: second.account.billingScope,
  } }));
  await Promise.all([connect(), manager.connect(other, agent)]);
  assert.equal(manager.forDispatch(other, agent).account.id, second.account.id);
  assert.notEqual(dispatch().profile.credentialRef, manager.forDispatch(other, agent).profile.credentialRef);
  backend.responses.set(second.profileId, read); // The active profile returned the FIRST account's identity.
  assert.equal((await manager.refresh(other, agent)).status, 'denied');
  assert.throws(() => manager.forDispatch(other, agent));
  await assert.rejects(manager.connect(other, agent));
  assert.equal(backend.reads.length, 3);
  assert.equal(dispatch().account.id, registration.account.id);
  assert.notEqual(dispatch().account.id, second.account.id);
});

test('one Account can serve multiple Agents via isolated namespaces, but IDs cannot alias a different contract', async t => {
  const { manager, registration, binding, agent, route, backend, connect, dispatch, read } = fixture(t);
  const second = { ...registration, agent: { ...agent, id: id<'agent'>(900), kind: 'opencode' as const },
    profileId: id<'authProfile'>(901) };
  assert.throws(() => manager.register(second));
  for (const namespace of ['../existing', 'Other', 'folder/alias', '']) {
    assert.throws(() => manager.register({ ...second, namespace }));
  }
  for (const change of [{ subject: 'other' }, { billingScope: 'other' }, { id: id<'account'>(903) },
    { ownership: 'disabled' as const }]) {
    assert.throws(() => manager.register({ ...second, namespace: 'other', account: { ...second.account, ...change } }));
  }
  manager.register({ ...second, namespace: 'other' });
  backend.responses.set(second.profileId, read);
  const other = { ...route, agentId: second.agent.id, backend: { ...binding,
    profile: { ...binding.profile, profileId: second.profileId, namespace: 'other' } } };
  await Promise.all([connect(), manager.connect(other, second.agent)]);
  assert.equal(manager.forDispatch(other, second.agent).account.id, dispatch().account.id);
  assert.throws(() => manager.forDispatch(other, agent));
  assert.throws(() => manager.forDispatch(route, second.agent));
});

test('exact Agent build, model/effort, provider, account, pool set, generation, spend and namespace are pinned', async t => {
  const { manager, agent, route, binding, connect } = fixture(t);
  await connect();
  for (const change of [{ id: id<'agent'>(700) }, { revision: 7 }, { availability: 'unknown' as const },
    { binaryIdentity: 'binary-changed' }, { adapterVersion: '2' }, { protocolVersion: '2' }]) {
    assert.throws(() => manager.forDispatch(route, { ...agent, ...change }));
  }
  const changes: RunRoute[] = [
    { ...route, providerId: id<'provider'>(701) }, { ...route, model: 'not-observed' }, { ...route, effort: null },
    { ...route, backend: { ...binding, quotaPoolIds: [] } },
    { ...route, backend: { ...binding, quotaPoolIds: [id<'quotaPool'>(701)] } },
    { ...route, backend: { ...binding, spend: 'explicit_budget' } },
    ...[{ accountId: id<'account'>(909) }, { profileId: id<'authProfile'>(930) }, { generation: 2 },
      { namespace: 'changed' }].map(change => ({
      ...route, backend: { ...binding, profile: { ...binding.profile, ...change } },
    })),
  ];
  for (const bad of changes) assert.throws(() => manager.forDispatch(bad, agent), /account_binding/);
});

test('a discovery snapshot is not an inference result or a grant of quota', async t => {
  const { manager, agent, route, respond, read, refresh, connect, dispatch, remote } = fixture(t);
  await connect();
  for (const change of [{ model: 'unavailable' }, { model: 'unknown' }, { effort: 'unsupported' },
    { effort: 'provider_default' }, { effort: 'unknown' }] as const) {
    respond(p => ({ ...read(p), ...change }));
    assert.equal((await refresh()).status, 'authorized');
    assert.throws(dispatch);
  }
  respond(p => ({ ...read(p), observations: [] }));
  await refresh();
  assert.deepEqual(dispatch().observations, []);
  const limited = { ...remote.observations[0]!, status: 'limited' as const, resetsAt: null };
  respond(p => ({ ...read(p), observations: [limited] }));
  await refresh();
  assert.deepEqual(dispatch().observations, [limited]);
  const defaultEffort = { ...route, effort: null };
  await manager.refresh(defaultEffort, agent);
  assert.doesNotThrow(() => manager.forDispatch(defaultEffort, agent));
  assert.throws(dispatch);
});

test('auth expiry, revocation, and drift invalidate previous facts immediately', async t => {
  for (const authorization of ['expired', 'denied', 'unknown'] as const) {
    const { backend, connect, refresh, dispatch, respond, read } = fixture(t);
    await connect();
    respond(p => ({ ...read(p), authorization }));
    assert.equal((await refresh()).status, authorization);
    assert.throws(dispatch);
    await assert.rejects(refresh());
    assert.equal(backend.logins.length, 1);
  }
  for (const change of [{ subject: 'changed' }, { billingScope: 'org2' }, { providerId: id<'provider'>(11) }]) {
    const { connect, refresh, dispatch, respond, read, remote } = fixture(t);
    await connect();
    const { identity } = remote;
    assert.equal(identity.status, 'verified');
    respond(p => ({ ...read(p), identity: { ...identity, ...change } }));
    assert.equal((await refresh()).status, 'denied');
    assert.throws(dispatch);
    await assert.rejects(connect());
  }
});

test('current sample only: stale expiry, read-time clock rollback and invalidation require new evidence', async t => {
  const { backend, clock, profile, connect, refresh, dispatch, read, respond } = fixture(t);
  await connect();
  clock.advance(30_000);
  assert.throws(dispatch);
  await refresh();
  assert.doesNotThrow(dispatch);
  const now = clock.now();
  clock.now = () => now - 1;
  assert.throws(dispatch);
  clock.now = () => now;
  assert.throws(dispatch);
  await refresh();
  backend.invalidate(profile);
  assert.throws(dispatch);
  respond(p => ({ ...read(p), observedAt: now + 1 }));
  assert.equal((await refresh()).status, 'unknown');
  assert.throws(dispatch);
});

test('concurrent refresh fails closed; invalidation fences an in-flight observation', async t => {
  const { manager, backend, connect, refresh, dispatch, read, respond, profile } = fixture(t);
  await connect();
  const hold = deferred<void>();
  respond(async p => { await hold.promise; return read(p); });
  const pending = refresh();
  assert.throws(dispatch);
  await assert.rejects(refresh());
  manager.invalidate(profile, 1);
  hold.resolve();
  assert.equal((await pending).status, 'denied');
  assert.throws(dispatch);
  assert.equal(backend.reads.length, 2);
});

test('explicit generation change, history replay and late backend result cannot restore an old Account', async t => {
  const { manager, registration, backend, clock, route, binding, connect, refresh, dispatch, read, respond, profile } = fixture(t);
  await connect();
  const hold = deferred<void>();
  respond(async p => { await hold.promise; return read(p); });
  const pending = refresh();
  const next = { ...registration, namespace: 'new-home', method: 'official_browser' as const };
  const registered = manager.replace(next, 1);
  assert.equal(registered.generation, 2);
  assert.throws(() => manager.replace({ ...next, namespace: 'newer' }, 1));
  assert.throws(() => manager.invalidate(profile, 1));
  assert.throws(() => manager.replace(registration, 2));
  assert.throws(dispatch);
  const updated = { ...route, backend: { ...binding, profile: { ...binding.profile, namespace: next.namespace, generation: 2 } } };
  respond(read);
  assert.equal((await manager.connect(updated, registration.agent)).status, 'authorized');
  hold.resolve();
  await assert.rejects(pending);
  assert.equal(manager.forDispatch(updated, registration.agent).profile.generation, 2);
  const restart = new AccountManager(backend, clock, manager.history());
  assert.throws(() => restart.forDispatch(updated, registration.agent));
  await assert.rejects(restart.connect(route, registration.agent));
  await restart.connect(updated, registration.agent);
  restart.invalidate(profile, 2);
  const afterRetirement = new AccountManager(backend, clock, restart.history());
  await assert.rejects(afterRetirement.connect(updated, registration.agent));
});

test('backend exceptions, unexpected fields, metadata injection and raw identity mismatch are never retained or returned', async t => {
  const { manager, registration, connect, refresh, dispatch, read, respond, profile } = fixture(t);
  const canary = 'secret_canary_xxxx';
  let getterCalls = 0;
  assert.throws(() => manager.register({ ...registration, credentialRef: canary } as ProfileRegistration));
  await connect();
  const first = dispatch();
  const cases: ((p: ProfileProbe) => CredentialReading)[] = [
    () => { throw new Error(canary); },
    p => ({ ...read(p), rawToken: canary }),
    p => ({ ...read(p), identity: { ...read(p).identity, rawToken: canary } }),
    p => ({ ...read(p), isolated: false }),
    p => ({ ...read(p), observations: [{ ...first.observations[0]!, secret: canary }] }),
    p => ({ ...read(p), observations: [{ ...first.observations[0]!, poolId: id<'quotaPool'>(123) }] }),
    p => ({ ...read(p), observations: [first.observations[0]!, first.observations[0]!] }),
    p => ({ ...read(p), probe: { ...p, requestId: canary } }),
    p => Object.defineProperty(read(p), 'model', { get() { getterCalls++; throw new Error(canary); } }),
  ];
  for (const response of cases) {
    respond(response);
    const auth = await refresh();
    assert.equal(auth.status, 'unknown');
    assert.throws(dispatch, /account_binding/);
    assert.ok(!JSON.stringify([manager, manager.history(), manager.snapshot(profile), auth]).includes(canary));
  }
  assert.equal(getterCalls, 0);
});

test('real OwnershipGate invokes the synchronous account fence again after intent persistence', async t => {
  const { owned, facts, remote, backend, profile, connect, dispatch } = fixture(t);
  await connect();
  const deps = { ...owned.deps, dispatchFacts: () => ({ ...facts, backend: { ...remote, ...dispatch() } }) };
  owned.store.afterAttemptCommit = async () => { backend.invalidate(profile); };
  await assert.rejects(startOwnedExecution(deps, owned.intent, owned.adapter,
    { kind: 'fresh', prompt: 'fake' }, owned.audit), /account_binding/);
  assert.equal(owned.adapter.calls.length, 0);
});

test('ambiguous identity and drift with a second malformed signal never reinstate the old Session generation', async t => {
  for (const form of ['unknown', 'drift', 'expired_drift'] as const) {
    const { manager, remote, profile, connect, refresh, dispatch, read, respond } = fixture(t);
    const { identity } = remote;
    assert.equal(identity.status, 'verified');
    await connect();
    respond(p => ({
      ...read(p), authorization: form === 'expired_drift' ? 'expired' : 'authorized',
      identity: form === 'unknown' ? { status: 'unknown' } : { ...identity, billingScope: 'changed' },
      observations: [{ ...remote.observations[0]!, sequence: -1 }],
    }));
    await refresh();
    assert.equal(manager.snapshot(profile).profile.status, 'denied');
    await assert.rejects(connect(), /account_binding/);
    assert.throws(dispatch, /account_binding/);
  }
});

test('login denied while a replacement is pending cannot reach observe or authorize the wrong generation', async t => {
  const { manager, backend, registration, connect, profile, dispatch } = fixture(t);
  const hold = deferred<void>();
  backend.login = async () => { await hold.promise; };
  const pending = connect();
  await assert.rejects(connect(), /account_binding/);
  manager.replace({ ...registration, namespace: 'second-home' }, 1);
  hold.resolve();
  await assert.rejects(pending, /account_binding/);
  assert.equal(backend.reads.length, 0);
  assert.equal(manager.snapshot(profile).profile.generation, 2);
  assert.throws(dispatch);
});

test('a clock rollback before refresh starts revokes the previous admission until fresh evidence arrives', async t => {
  const { backend, clock, connect, refresh, dispatch } = fixture(t);
  await connect();
  const now = clock.now();
  clock.now = () => now - 1;
  await assert.rejects(refresh(), /account_binding/);
  clock.now = () => now;
  assert.equal(backend.reads.length, 1);
  assert.throws(dispatch, /account_binding/);
  await refresh();
  assert.equal(backend.reads.length, 2);
  assert.doesNotThrow(dispatch);
});

test('probe creation never leaks a clock exception or restores earlier authorization', async t => {
  const { connect, clock, dispatch, refresh } = fixture(t);
  await connect();
  const now = clock.now();
  clock.now = () => { throw Error('private clock diagnostic'); };
  await assert.rejects(refresh(), { message: 'account_binding' });
  clock.now = () => now;
  assert.throws(dispatch, /account_binding/);
  assert.equal((await refresh()).status, 'authorized');
});

test('retirement during probe preparation prevents a stale login', async t => {
  const { connect, clock, backend, manager, profile } = fixture(t);
  clock.now = () => { manager.invalidate(profile, 1); return 100; };
  await assert.rejects(connect(), /account_binding/);
  assert.equal(backend.logins.length, 0);
  assert.equal(backend.reads.length, 0);
  assert.equal(manager.snapshot(profile).profile.status, 'denied');
});
