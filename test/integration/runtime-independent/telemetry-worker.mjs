// A disposable Node worker thread. Not a daemon, launchd job, or real Agent.
// Hold a worker-side write until the synthetic parent commits it to SQLite.
import { parentPort } from 'node:worker_threads';
import { load } from './wire-fixture.mjs';
const {TelemetryPump}=await load('src/v2/runtime-status/telemetry.ts');
let reads=0,outstanding=0,maximum=0,acknowledge;
const pump=new TelemetryPump(async()=>++reads,async sample=>{
  maximum=Math.max(maximum,++outstanding);
  const written=Promise.withResolvers();
  acknowledge=written;
  parentPort.postMessage({kind:'sample',sample});
  try{await written.promise;}finally{outstanding--;}
});
parentPort.on('message',async message=>{
  if(message==='tick'){
    try{await pump.tick();parentPort.postMessage({kind:'done'});}
    catch{parentPort.postMessage({kind:'held'});}
  }else if(message==='pressure'){
    const first=pump.tick();
    let coalesced=true;
    for(let n=0;n<10_000;n++)coalesced&&=first===pump.tick();
    parentPort.postMessage({kind:'blocked',reads,outstanding,maximum,coalesced});
  }else if(message==='commit')acknowledge.resolve();
  else if(message==='failed')acknowledge.reject(new Error('fixture write failure'));
  else if(message==='close'){
    await pump.close();parentPort.close();
  }
});
