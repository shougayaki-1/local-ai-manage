import { parentPort, workerData, threadId } from 'node:worker_threads';
import { audit, policy, Scheduler, services, tickets } from './fixture.mjs';

const { path, index, anchor, gate, parties } = workerData;
const lock = new Int32Array(gate);
const f = await services();
const client = new Scheduler(path, anchor, policy, f.services);
try {
  Atomics.add(lock,0,1);
  Atomics.notify(lock,0);
  const end=performance.now()+15_000;
  while(Atomics.load(lock,0)<parties) {
    const active=Atomics.load(lock,0);
    if (active>=parties) break;
    if (performance.now()>=end) throw new Error('barrier timeout');
    Atomics.wait(lock,0,active,100);
  }
  const result = await client.dispatch(tickets[index], audit);
  const done = await result.done;
  parentPort.postMessage({index,threadId,kind:result.kind,reason:result.reason,
    done:done?.kind,spawns:f.spawns,activations:f.activations});
} finally {client.close();}
