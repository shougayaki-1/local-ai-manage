import { AccountManager } from '../../src/v2/account-manager/index.ts';
import type { CredentialBackend, CredentialReading, ProfileProbe } from '../../src/v2/account-manager/index.ts';
import type { DispatchFacts } from '../../src/v2/authority.ts';
import type { Id } from '../../src/v2/model.ts';
import type { Clock } from '../../src/v2/ports.ts';

export class FakeCredentials implements CredentialBackend {
  readonly logins: ProfileProbe[] = [];
  readonly reads: ProfileProbe[] = [];
  readonly responses = new Map<Id<'authProfile'>, (probe: ProfileProbe) => CredentialReading | Promise<CredentialReading>>();
  readonly current = new Map<Id<'authProfile'>, string>();
  async login(probe: ProfileProbe) { this.logins.push(structuredClone(probe)); }
  async observe(probe: ProfileProbe) {
    if (probe.route.backend.kind !== 'remote') throw new Error('not_remote');
    const { profileId } = probe.route.backend.profile;
    const response = this.responses.get(profileId);
    if (!response) throw new Error('unconfigured_fixture');
    this.reads.push(structuredClone(probe));
    this.current.set(profileId, probe.requestId);
    return response(probe);
  }
  invalidate(id: Id<'authProfile'>) { this.current.delete(id); }
  isCurrent(probe: ProfileProbe) {
    return probe.route.backend.kind === 'remote'
      && this.current.get(probe.route.backend.profile.profileId) === probe.requestId;
  }
}

export function fakeAccounts(facts: Pick<DispatchFacts, 'agent' | 'approvedRoute' | 'backend'>, clock: Clock) {
  const { agent, backend: remote } = facts;
  if (remote.kind !== 'remote') throw new Error('not_remote');
  const { profile, account, identity, observations } = remote;
  const backend = new FakeCredentials();
  const manager = new AccountManager(backend, clock);
  const registration = { account, agent, profileId: profile.id, namespace: profile.namespace, method: 'official_cli' as const };
  manager.register(registration);
  const read = (probe: ProfileProbe): CredentialReading => ({
    probe, authorization: 'authorized', isolated: true, identity, observedAt: clock.now(), validUntil: clock.now() + 30_000,
    model: 'available', effort: probe.route.effort === null ? 'provider_default' : 'supported', observations,
  });
  backend.responses.set(profile.id, read);
  return { manager, backend, registration, read };
}
