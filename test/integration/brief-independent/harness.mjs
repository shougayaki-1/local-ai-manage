// Independent black-box harness: launch only this checkout's disposable synthetic scenario.
// No credentials, database paths or endpoints are accepted from the invocation.
import assert from 'node:assert/strict';
import { randomUUID,createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
export const load = file => import(pathToFileURL(resolve(file)).href);
export const { controlScenario } = await load('test/fixtures/runtime-controls.ts');
export const { openStatusServer } = await load('src/v2/runtime-status/server.ts');
export const { actionKinds } = await load('src/v2/runtime-status/actions-contract.ts');
export const targetHead='266b8bfb63cc6f092dd03516759f896a84e574fd893b7870e3c105de69d8d3e1';
export const exactBody='diff --git a/action.txt b/action.txt\n--- a/action.txt\n+++ b/action.txt\n@@ -1 +1 @@\n-決定\n+保存\n';
export const digest = input => createHash('sha256').update(input).digest('hex');
export const target = snapshot => {
  const review = snapshot.reviews.find(x=>x.diff?.head===targetHead);
  assert.equal(review?.diff.digest,'sha256:'+digest(exactBody));
  return review;
};
export async function work({clock=Date.now,faults={}}={}){
  const f=await controlScenario(clock,faults,{workbench:true});
  const read=()=>f.display.read(f.scope);
  const grant={...f.scope, capabilities:[...f.capabilities], authorized:()=>true};
  const menu=()=>f.actions.menu(grant);
  const command=(kind,id=target(read()).taskId,items=menu())=>{
    const action=items.actions.find(a=>a.kind===kind&&a.taskId===id);
    assert.ok(action,'No menu row: '+kind);
    return {cursor:items.cursor,optionId:action.id,requestId:randomUUID()};
  };
  const execute=(req,g=grant)=>f.actions.execute(g,req);
  const run=(kind,id)=>execute(command(kind,id));
  return {...f,read,grant,menu,command,execute,run};
}
export const artifactFolder=()=>{
  const folder=resolve(process.env.BRIEF_ARTIFACT_DIR??'brief-independent-output');
  mkdirSync(folder,{recursive:true});
  return folder;
};
export async function launch(){
  const { chromium }=createRequire(resolve('package.json'))('playwright');
  return chromium.launch({headless:true,...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{})});
}
export async function dashboard(browser,{width=1440,height=width===1440?960:844,dark=false,fixture,web='dist/runtime',intervalMs=600}={}){
  const f=fixture??await work();
  const server=await openStatusServer({display:f.display,scope:f.scope,actions:f.actions,capabilities:f.capabilities,webRoot:web,intervalMs});
  const page=await browser.newPage({viewport:{width,height},colorScheme:dark?'dark':'light',locale:'ja-JP',timezoneId:'Asia/Tokyo'});
  const stats={outside:0,post:0,navigation:0,scriptErrors:0,bootstrap:0,csp:false};
  let tracking=false;
  page.setDefaultTimeout(8_000);
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin!==server.origin){
      stats.outside++;return route.abort();
    }
    return route.continue();
  });
  page.on('request',request=>{
    const path=new URL(request.url()).pathname;
    if(path==='/api/v2/bootstrap'&&request.method()==='POST')stats.bootstrap++;
    if(path==='/api/v2/actions'&&request.method()==='POST')stats.post++;
  });
  page.on('response',resp=>{
    if(new URL(resp.url()).pathname!=='/')return;
    const policy=resp.headers()['content-security-policy']??'';
    stats.csp=["script-src 'self'","connect-src 'self'","frame-ancestors 'none'"].every(x=>policy.includes(x));
  });
  page.on('pageerror',()=>stats.scriptErrors++);
  page.on('framenavigated',frame=>{if(tracking&&frame===page.mainFrame())stats.navigation++;});
  const close=async()=>{try{await page.context().close();}finally{try{await server.close();}finally{await f.close();}}};
  try{
    await page.goto(server.url,{waitUntil:'domcontentloaded'}).catch(()=>{});
    const panel=page.getByRole('region',{name:'判断材料と操作'});
    const approve=panel.getByRole('button',{name:/承認/});
    const checkbox=panel.getByRole('checkbox');
    await checkbox.waitFor();
    assert.equal(new URL(page.url()).pathname,'/');
    assert.ok(!new URL(page.url()).hash);
    assert.equal(stats.bootstrap,1);assert.ok(stats.csp);
    await page.evaluate(async()=>{await document.fonts.ready; window.__humanPress=0;
      document.addEventListener('pointerdown',e=>{if(e.isTrusted&&e.isPrimary)window.__humanPress++;},{capture:true});
    });
    tracking=true;
    return {page,f,server,panel,approve,checkbox,stats,close,clicks:()=>page.evaluate(()=>window.__humanPress)};
  }catch(error){await close();throw error;}
}
