import { isTimestamp } from '../authority.ts';
import { parseId, type Id, type RunRoute, type RunSpec } from '../model.ts';
import { checkRoute, copyData, fields, requirePolicy } from '../project-registry/policy.ts';
import type { Runtime, Services } from '../scheduler/ports.ts';
import { matchOllamaPin, type OllamaPin } from './catalog.ts';
import { runnerContext } from './runner.ts';

// Controller-issued identities. Rotate the generation on machine changes and
// the instance ID when the serving process changes. Neither comes from a ticket.
type Source = Readonly<{
  machineId: Id<'machine'>;
  generation: number;
  capacityId: Id<'machineCapacity'>;
  instanceId: Id<'ollamaInstance'>;
}>;
export type LocalTarget = Readonly<{ source: Source; pin: OllamaPin }>;

type Sample<T> = Readonly<{ source: Source; observedAt: number; validUntil: number; value: T }>;
type Load =
  | { status: 'available'; availableSlots: number }
  | { status: 'overloaded'; availableSlots: 0 }
  | { status: 'unknown'; availableSlots: null };

export type LocalSnapshot = Readonly<{
  listener: Sample<{ host: string; loopbackOnly: boolean | null }>;
  cloudDisabled: Sample<boolean | null>;
  capacity: Sample<Load>;
  tags: Sample<unknown>;
  runners: Sample<unknown>;
}>;

/** Bind once per controller generation. A runner replacement requires a new
 * binding, even when every probe already reports the replacement together. */
export function bindLocalRuntime(target: LocalTarget,
  read: (spec: RunSpec) => { runtime: Runtime; snapshot: LocalSnapshot } | null,
  clock: Services['clock']): Services['runtime'] {
  const fixed = copyData(target);
  let last = 0;
  let reading = false;
  return spec => {
    if (reading) return null;
    reading = true;
    try {
      const route = copyData(spec.route);
      const probes = read(structuredClone(spec));
      const now = clock.now();
      if (!isTimestamp(now) || now < last) return null;
      last = now;
      return probes && localRuntime(route, probes.runtime, fixed, probes.snapshot, now);
    } catch {
      return null;
    } finally { reading = false; }
  };
}

/** Synchronous projection for Services.runtime. All probes and authentication
 * happen outside admission. Never synthesizes a capability or acquires a slot. */
export function localRuntime(route: RunRoute, base: Runtime, target: LocalTarget,
  snapshot: LocalSnapshot | null, now: number): Runtime | null {
  if (!snapshot || !isTimestamp(now)) return null;
  try {
    const requested = copyData(route);
    checkRoute(requested);
    const runtime = copyData(base);
    const policy = copyData(target);
    const samples = copyData(snapshot);
    const { source, pin } = policy;
    const { backend } = requested;
    fields(runtime, 'workerId machineId ownerEpoch agent provider approvals capabilities observedAt validUntil');
    fields(policy, 'source pin');
    fields(source, 'machineId generation capacityId instanceId');
    fields(pin, 'name digest');
    fields(samples, 'listener cloudDisabled capacity tags runners');
    parseId(source.machineId);
    parseId(source.instanceId);
    requirePolicy(isTimestamp(source.generation) && source.generation > 0
      && runtime.machineId === source.machineId && runtime.agent.id === requested.agentId
      && runtime.provider.kind === 'local' && runtime.provider.id === requested.providerId
      && backend.kind === 'local' && backend.capacityId === source.capacityId
      && requested.model === pin.name && backend.modelDigest === pin.digest);

    let { observedAt, validUntil } = runtime;
    requirePolicy(isTimestamp(observedAt) && isTimestamp(validUntil));
    for (const sample of Object.values(samples)) {
      fields(sample, 'source observedAt validUntil value');
      fields(sample.source, 'machineId generation capacityId instanceId');
      requirePolicy(sample.source.machineId === source.machineId && sample.source.generation === source.generation
        && sample.source.capacityId === source.capacityId && sample.source.instanceId === source.instanceId
        && isTimestamp(sample.observedAt) && isTimestamp(sample.validUntil));
      observedAt = Math.max(observedAt, sample.observedAt);
      validUntil = Math.min(validUntil, sample.validUntil);
    }
    requirePolicy(observedAt <= now && now < validUntil);
    const listener = samples.listener.value;
    fields(listener, 'host loopbackOnly');
    requirePolicy(listener.host === '127.0.0.1' && listener.loopbackOnly === true && samples.cloudDisabled.value === true);
    const installed = matchOllamaPin(samples.tags.value, pin);
    const limit = runnerContext(samples.runners.value, pin);
    requirePolicy(installed.status === 'matched' && limit !== null && limit === backend.effectiveContextTokens);

    const load = samples.capacity.value;
    fields(load, 'status availableSlots');
    requirePolicy((load.status === 'available' && Number.isSafeInteger(load.availableSlots) && load.availableSlots > 0)
      || (load.status === 'overloaded' && load.availableSlots === 0)
      || (load.status === 'unknown' && load.availableSlots === null));
    return { ...runtime, observedAt, validUntil, local: {
      kind: 'local', localOnlyVerified: true, modelDigest: installed.model.digest, effectiveContextTokens: limit,
      machine: { id: source.capacityId, machineId: source.machineId, revision: source.generation,
        status: load.status === 'overloaded' ? 'unavailable' : load.status,
        localInferenceSlots: load.availableSlots ?? 0 },
    } };
  } catch {
    // Do not carry a previously positive observation across a failed refresh.
    return null;
  }
}
