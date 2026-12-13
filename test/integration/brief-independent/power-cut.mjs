// Child process fixture only. Never opens an input DB. No termination of another process.
import assert from 'node:assert/strict';
import {writeSync} from 'node:fs';
import {inspection} from './sqlite-fixture.mjs';
const [when,operation]=process.argv.slice(2);
assert.ok(['before','after'].includes(when));
assert.ok(['approve','hold_review','request_changes'].includes(operation));
const f=await inspection();
try{
  const request=f.command(operation);
  const record={attempt:f.attempt,count:f.count(),revision:f.read().revision};
  const stop=f.boundary(when,()=>{
    writeSync(1,JSON.stringify(record)+'\n');
    process.exit(when==='before'?81:82);
  });
  await f.execute(request);
  stop();
  assert.fail('expected intentional inspection-process exit');
}finally{await f.close();}
