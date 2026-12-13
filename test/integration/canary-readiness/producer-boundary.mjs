// Deterministic observations, not a test of physical I/O or launchd.
// No production writes/import of a Worker. Only the sidecar producer is loaded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';
const file = name => pathToFileURL(resolve(name)).href;
const legacy = file('engine/care-record/telemetry.mjs');
const { TelemetryPump } = await import(file('src/v2/runtime-status/telemetry.ts'));
const { Telemetry } = await import(file('src/v2/supervisor/telemetry.ts'));

// Give precisely that module an in-memory file channel with controllable fsync.
const fake = 'data:text/javascript,' + encodeURIComponent(`
  export const starts = [];
  export const barriers = Array.from({length: 8}, () => ({
    entered: Promise.withResolvers(), completion: Promise.withResolvers(),
  }));
  export async function open() {
    const index = starts.length;
    return {
      async writeFile(body) { starts.push(JSON.parse(body)); },
      async sync() {
        barriers[index].entered.resolve();
        await barriers[index].completion.promise;
      },
      async close() {},
    };
  }
  export async function rename() {}
  export async function unlink() {}
`);
const channel = await import(fake);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (context.parentURL === legacy && name === 'node:fs/promises') return { url: fake, shortCircuit: true };
    return next(name, context);
  },
});
const { createTelemetry } = await import(legacy);
hooks.deregister();

test('historical observation: each delayed legacy sync accepts one further periodic write, not one per tick', async () => {
  const { barriers, starts } = channel;
  let tick;
  const producer = createTelemetry('in-memory-only', 'synthetic/repo', {
    now: () => 250, setInterval: callback => { tick = callback; return null; }, clearInterval: () => {},
  });
  const initial = producer.update({ current: { number: 4, stage: 'implement' }, status: 'running' });
  const pending = [initial];
  for (let index = 0; index < 3; index++) {
    await barriers[index].entered.promise;
    const wave = Array.from({ length: 20 }, () => tick());
    assert.equal(new Set(wave).size, 1);
    assert.equal(starts.length, index + 1);
    pending.push(wave[0]);
    barriers[index].completion.resolve();
  }
  await barriers[3].entered.promise;
  barriers[3].completion.resolve();
  await Promise.all(pending);
  assert.equal(starts.length, 4);
  const end = producer.close();
  await barriers[4].entered.promise;
  barriers[4].completion.resolve();
  await end;
  assert.deepEqual(starts.map(v => v.lifecycle), ['active', 'active', 'active', 'active', 'stopped']);
});

test('v2 GUI pump keeps the identical pending promise through commit and closes without adding a write', async () => {
  const entering = Promise.withResolvers();
  const complete = Promise.withResolvers();
  let sampled = 0, calls = 0;
  const pump = new TelemetryPump(async () => ++sampled, async () => { calls++; entering.resolve(); await complete.promise; });
  const pending = pump.tick();
  await entering.promise;
  for (let i = 0; i < 60; i++) assert.equal(pump.tick(), pending);
  const closing = pump.close();
  await assert.rejects(pump.tick(), /telemetry_closed/);
  complete.resolve();
  await Promise.all([closing, pending]);
  assert.deepEqual([sampled, calls], [1, 1]);
});

test('v2 supervisor: busy ticks never begin, a failed flush frees the next explicit tick', async () => {
  const entering = Promise.withResolvers();
  const complete = Promise.withResolvers();
  let calls = 0;
  const producer = new Telemetry();
  const sample = async () => ++calls;
  const pending = producer.tick(sample, async () => { entering.resolve(); await complete.promise; });
  await entering.promise;
  for (let i = 0; i < 60; i++) assert.equal(await producer.tick(sample, async () => {}), false);
  assert.equal(calls, 1);
  complete.reject(Error('synthetic write failure'));
  await assert.rejects(pending, /synthetic write failure/);
  assert.equal(await producer.tick(sample, async () => {}), true);
  assert.equal(calls, 2);
});
