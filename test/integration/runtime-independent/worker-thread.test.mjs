import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { fixture,intercept,short,sample } from './display-fixture.mjs';

// Isolate the accepted pump in a real JS worker, but only a disposable
// test controller owns SQLite. This does not exercise the legacy v1 worker.
test('synthetic worker -> Scheduler observation -> WAL: 10k ticks coalesce until commit, failed writes stay invisible',
  {timeout:15_000},async t=>{
    const f=await fixture(t);
    const actor=new Worker(new URL('./telemetry-worker.mjs',import.meta.url));
    t.after(()=>actor.terminate());
    const send=async message=>{
      const received=once(actor,'message');actor.postMessage(message);
      return (await received)[0];
    };
    const before=await f.read();
    for(const [n,verdict] of [[1,'failed'],[2,'commit']]){
      const offered=await send('tick');
      assert.deepEqual(offered,{kind:'sample',sample:n});
      const pressure=await send('pressure');
      assert.deepEqual(pressure,{kind:'blocked',reads:n,outstanding:1,maximum:1,coalesced:true});
      assert.deepEqual(await f.read(),before);
      const write=()=>f.s.observe({observation:sample(short,{observedAt:100,sequence:n+1}),remaining:n+3,source:'official'});
      if(verdict==='failed'){
        let pending;
        const restore=intercept(f,'SELECT 1 FROM windows',()=>{pending=f.read();throw Error('fixture write failed');});
        try{assert.throws(write);}finally{restore();}
        assert.deepEqual(await pending,before);
        assert.deepEqual(await f.read(),before);
        assert.deepEqual(await send('failed'),{kind:'held'});
      }else{
        write();
        assert.deepEqual(await send('commit'),{kind:'done'});
      }
    }
    const after=await f.read();
    assert.equal(after.revision,before.revision+1);
    assert.equal(after.quota.find(q=>q.id===short).remaining,5);
    const exited=once(actor,'exit');
    actor.postMessage('close');
    assert.deepEqual(await exited,[0]);
  });
