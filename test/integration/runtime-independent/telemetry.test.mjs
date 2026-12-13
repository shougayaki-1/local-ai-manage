import test from 'node:test';
import assert from 'node:assert/strict';
import { load,tick } from './wire-fixture.mjs';
const { TelemetryPump }=await load('src/v2/runtime-status/telemetry.ts');

test('worker telemetry: persistence cannot be overtaken by another sample even under sustained demand',async t=>{
  const observed=Promise.withResolvers(),committing=Promise.withResolvers(),release=Promise.withResolvers();
  let samples=0,writers=0,parallel=0,maximum=0;
  const values=[];
  const pump=new TelemetryPump(async()=>{samples++;if(samples===1)await observed.promise;return samples;},async sample=>{
    writers++;maximum=Math.max(maximum,++parallel);
    if(writers===1){committing.resolve();await release.promise;}
    values.push(sample);parallel--;
  });
  t.after(()=>{release.resolve();return pump.close();});
  const first=pump.tick();
  await tick();
  for(let i=0;i<5000;i++)pump.tick();
  assert.equal(samples,1);
  assert.equal(writers,0);
  observed.resolve();await committing.promise;
  for(let i=0;i<5000;i++)pump.tick();
  await tick();
  assert.equal(samples,1);
  assert.equal(writers,1);
  assert.equal(maximum,1);
  release.resolve();
  await first;await tick();await tick();
  assert.ok(samples<=2,'backlog must be bounded independently of demand');
  assert.equal(maximum,1);
  assert.equal(values[0],1);
  await pump.tick();await tick();
  assert.ok(samples>=2);
  assert.deepEqual(values,Array.from({length:values.length},(_,index)=>index+1));
  const ended=samples;
  await pump.close();
  await assert.rejects(pump.tick(),/closed/);
  await tick();
  assert.equal(samples,ended);
});

test('worker telemetry: failed commit is not published or automatically multiplied, next tick can recover',async t=>{
  const success=[];let reads=0,commits=0;
  const pump=new TelemetryPump(async()=>++reads,async value=>{
    commits++;
    if(commits===1)throw new Error('synthetic durable write failed');
    success.push(value);
  });
  t.after(()=>pump.close());
  try{await pump.tick();}catch{/* caller may receive the failed write */}
  await tick();
  assert.equal(reads,1);assert.equal(commits,1);
  assert.deepEqual(success,[]);
  await pump.tick();await tick();
  assert.deepEqual(success,[2]);
});
