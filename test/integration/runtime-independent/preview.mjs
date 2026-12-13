import { resolve } from 'node:path';
import { load,root } from './wire-fixture.mjs';

// The only test using the delivered preview scenario is E2E, to check the
// actual user-facing screens. The WAL, SSE and permission checks seed a
// separate installation through the prior independent #36 controller.
export async function openPreview(){
  const {scenario}=await load('test/fixtures/runtime-status.ts');
  const {openStatusServer}=await load('src/v2/runtime-status/server.ts');
  const f=await scenario();
  let server;
  try{
    server=await openStatusServer({display:f.display,scope:f.scope,
      webRoot:resolve(process.env.RUNTIME_REVIEW_DIST??resolve(root,'dist/runtime')),
      intervalMs:750,ttlMs:180_000});
    return {server,scenario:f,async close(){
      try{await server.close();}finally{await f.close();}
    }};
  }catch(e){await f.close();throw e;}
}
