// Browser instrumentation, synthetic preview only. Never record URLs, cookies or command bodies.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {root,bench,openStatusServer} from './bench.mjs';

export async function withLocalView(browser,{width,height,colorScheme='light',faults={},afterCommit},exercise) {
  const r=await bench(null,{realClock:true,faults});
  let server,ctx;
  try {
    let applied=0;
    const actions=afterCommit ? {
      menu:g=>r.actions.menu(g),
      execute:async(g,input)=>{
        const outcome=await r.actions.execute(g,input);
        if(outcome.status==='applied')await afterCommit(++applied,server);
        return outcome;
      },
    }:r.actions;
    server=await openStatusServer({display:r.display,scope:r.scope,actions,
      capabilities:r.capabilities,intervalMs:250,ttlMs:180000,webRoot:join(root,'dist/runtime')});
    const origin=new URL(server.origin);
    assert.equal(origin.hostname,'127.0.0.1');
    assert.equal(origin.protocol,'http:');
    ctx=await browser.newContext({viewport:{width,height},colorScheme,reducedMotion:'reduce',
      locale:'ja-JP',serviceWorkers:'block',acceptDownloads:false});
    const page=await ctx.newPage();
    page.setDefaultTimeout(10000);
    const errors=[],posts=new Set();
    page.on('pageerror',e=>errors.push(e.name));
    await ctx.route('**/*',async route=>{
      const req=route.request(),u=new URL(req.url());
      const isPost=req.method()==='POST';
      if(u.origin!==origin.origin || !(req.method()==='GET'||isPost&&['/api/v2/bootstrap','/api/v2/actions'].includes(u.pathname))){
        errors.push('non-preview request');await route.abort();return;
      }
      if(isPost&&u.pathname==='/api/v2/actions'){
        const data=req.postDataJSON();
        if(Object.keys(data).sort().join(' ')!=='cursor optionId requestId')errors.push('request with unexpected fields');
        if(posts.has(data.requestId))errors.push('request was automatically resubmitted');
        posts.add(data.requestId);
      }
      await route.continue();
    });
    // Count hardware-compatible pointer clicks, not label-activated checkbox proxies.
    // Keyboard activations are recorded separately; transitions are state changes.
    await page.addInitScript(()=>{
      const counts={clicks:0,keyActivations:0,navChanges:0,dialogs:0};
      let title,dialogs=new Set();
      const track=()=>{
        const h=document.querySelector('main h1')?.textContent;
        if(h&&title&&title!==h)counts.navChanges++;
        if(h)title=h;
        const shown=new Set([...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(d=>d.getClientRects().length));
        for(const d of shown)if(!dialogs.has(d))counts.dialogs++;
        dialogs=shown;
      };
      window.__reviewMeasure=()=>{track();return {...counts};};
      document.addEventListener('click',e=>{if(e.isTrusted&&e.detail>0)counts.clicks++;},true);
      document.addEventListener('keydown',e=>{if(e.isTrusted&&!e.repeat&&['Enter',' ','Escape'].includes(e.key))counts.keyActivations++;},true);
      new MutationObserver(track).observe(document,{childList:true,subtree:true});
    });
    const ready=(revision=r.read().revision)=>page.locator('main [data-operation=ready][data-feed=live][data-revision="'+revision+'"]').waitFor();
    const snap=async()=>({...await page.evaluate(()=>window.__reviewMeasure()),posts:posts.size});
    try {await page.goto(server.url,{waitUntil:'domcontentloaded'});} catch {throw Error('synthetic loopback startup failed');}
    await ready();
    assert.equal(posts.size,0);
    const result=await exercise({r,server,page,ready,snap,posted:()=>posts.size});
    assert.deepEqual(errors,[]);
    return result;
  } finally {
    await ctx?.close();
    await server?.close();
    await r.close();
  }
}
export const delta=(start,end)=>Object.fromEntries(Object.keys(start).map(k=>[k,end[k]-start[k]]));
export const profiles=[
  {width:1440,height:900,colorScheme:'light'},
  {width:390,height:844,colorScheme:'dark'},
  {width:320,height:640,colorScheme:'light'},
];
