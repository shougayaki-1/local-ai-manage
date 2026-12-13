// Independent read-only acceptance on a disposable, loopback-only runtime.
// No configuration, secret or launch command from a real environment is read.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { root } from './wire-fixture.mjs';
import { openPreview } from './preview.mjs';
const {chromium}=createRequire(join(root,'package.json'))('playwright');
const folder=process.env.RUNTIME_EVIDENCE && resolve(process.env.RUNTIME_EVIDENCE);
if(folder)await mkdir(folder,{recursive:true});
const screens=[
  ['dashboard','ダッシュボード'],['projects','プロジェクト'],['issues','Issue'],['sessions','セッション'],
  ['agents','エージェント'],['reviews','レビュー'],['settings','設定'],
];
const profiles=[[1440,900],[1024,800],[390,844],[320,640],[844,390]];
const themes=[['ライト','light'],['ダーク','dark']];
const observed=[], failures=[], summary=[];
const browser=await chromium.launch({executablePath:process.env.RUNTIME_CHROMIUM});
try{
  for(const [w,h] of profiles){
    const {server,scenario,close}=await openPreview();
    const origin=new URL(server.origin);
    assert.equal(origin.hostname,'127.0.0.1');
    assert.equal(origin.protocol,'http:');
    const context=await browser.newContext({viewport:{width:w,height:h},locale:'ja-JP',reducedMotion:'reduce',
      colorScheme:'light',serviceWorkers:'block',acceptDownloads:false});
    const page=await context.newPage();
    page.setDefaultTimeout(8000);
    const requests=new Set(),warnings=[];
    page.on('pageerror',e=>failures.push([w,'script',e.name]));
    page.on('console',m=>{if(m.type()==='error')warnings.push('console error');});
    const nav=page.getByRole('navigation',{name:'メインナビゲーション'});
    const main=page.getByRole('main');
    const app=main.locator('[data-revision]');
    await context.route('**/*',async route=>{
      const request=route.request(),u=new URL(request.url()),method=request.method();
      if(u.origin!==origin.origin || (method!=='GET' && !(method==='POST' && u.pathname==='/api/v2/bootstrap'))){
        failures.push([w,'nonlocal or unauthorized request',method]);await route.abort();return;
      }
      if(u.pathname.startsWith('/api/'))requests.add(method+' '+u.pathname);
      await route.continue();
    });
    async function stable(){
      await page.evaluate(async()=>{
        await document.fonts.ready;
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      });
    }
    async function navigate(label) {
      if (w<900) await page.getByRole('button',{name:'ナビゲーションを開く',exact:true}).click();
      const button=nav.getByRole('button',{name:new RegExp('^'+label+'(?: |$)')});
      await button.focus();
      await page.keyboard.press('Enter');
      await main.getByRole('heading',{name:label,level:1,exact:true}).waitFor();
      if(w<900)await nav.waitFor({state:'hidden'});
      else assert.equal(await button.getAttribute('aria-current'),'page');
      await stable();
      assert.equal(await main.getByRole('heading',{level:1}).count(),1);
      assert.ok((await page.title()).includes(label));
      assert.equal(await app.getAttribute('data-feed'),'live');
    }
    async function theme(label,mode){
      await page.getByRole('button',{name:'テーマを切り替える'}).click();
      await page.getByRole('menuitem',{name:label}).click();
      await page.locator('html[data-'+mode+']').waitFor({state:'attached'});
      await page.getByRole('menu').waitFor({state:'hidden'});
    }
    async function capture(key){
      if(!folder)return;
      await page.mouse.move(w-2,h-2);
      if(!key.endsWith('detail')){
        await page.keyboard.press('Escape');
        await page.getByRole('tooltip').waitFor({state:'hidden'});
      }
      await stable();
      await page.screenshot({path:join(folder,key+'.png'),animations:'disabled',fullPage:false});
    }
    async function measure(label,mode){
      const info=await page.evaluate(()=>{
        const visible=e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&!e.closest('[aria-hidden=true]');
        const all=selector=>Array.from(document.querySelectorAll(selector)).filter(visible);
        const fonts=Array.from(document.fonts).filter(f=>f.status==='loaded').map(f=>f.family.replace(/['"]/g,''));
        const clips=all('main .entry, main .staticRow, main .list, main .metric, main .overview, main section, main .runtime-data dd')
          .filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>[e.tagName,e.className,e.clientWidth,e.scrollWidth]);
        const controls=all('button,[role=button],input,select,textarea');
        const unnamed=controls.filter(e=>!e.innerText?.trim()&&!e.getAttribute('aria-label')&&
          !e.getAttribute('aria-labelledby')&&!e.labels?.length&&!e.title).length;
        const tiny=controls.filter(e=>{
          const r=(e.closest('label')||e).getBoundingClientRect();
          return Math.min(r.height,r.width)<23.9;
        }).length;
        const escaped=all('main h1, main .list>li>button, main .metric, main .runtime-data dd').filter(e=>{
          const r=e.getBoundingClientRect();return r.left< -1 || r.right>innerWidth+1;
        }).length;
        const behindBar=document.querySelector('main h1').getBoundingClientRect().top <
          (document.querySelector('header.MuiAppBar-root')?.getBoundingClientRect().bottom??0)-2;
        const main=document.querySelector('main').getBoundingClientRect();
        return {documentWidth:document.documentElement.scrollWidth,lang:document.documentElement.lang,
          clips,unnamed,tiny,escaped,behindBar,mainWidth:Math.round(main.width),
          fonts:[...new Set(fonts)].sort(),controls:controls.length,
          revision:Number(document.querySelector('main [data-revision]').dataset.revision)};
      });
      const record={width:w,height:h,label,mode,...info};observed.push(record);
      if(info.documentWidth!==w||info.unnamed||info.tiny||info.escaped||info.behindBar||info.lang!=='ja'||info.clips.length)
        failures.push([w,label,mode,info]);
      assert.ok(info.revision>0);
      if(info.mainWidth<w-(w>=900?300:20))failures.push([w,label,mode,'main too narrow']);
      for(const expected of ['Google Sans Flex','Noto Sans JP','Material Symbols Rounded']){
        if(!info.fonts.some(f=>f.includes(expected)))failures.push([w,label,mode,'missing local font',expected]);
      }
    }
    async function details(key){
      const entry=main.locator('.list>li>button').first();
      if(!await entry.count())return false;
      await entry.focus();
      await page.keyboard.press('Enter');
      const dialog=page.getByRole('dialog');
      await dialog.waitFor({state:'visible'});
      await stable();
      const title=await dialog.getAttribute('aria-labelledby');
      assert.ok(title);
      assert.ok((await page.locator('#'+title).innerText()).trim());
      await dialog.getByRole('button',{name:'閉じる',exact:true}).waitFor();
      for(let i=0;i<3;i++){
        await page.keyboard.press('Tab');
        assert.ok(await dialog.evaluate(e=>e.contains(document.activeElement)));
      }
      const clips=await dialog.evaluate(e=>Array.from(e.querySelectorAll('dd')).filter(row=>row.scrollWidth>row.clientWidth+2).length);
      if(clips)failures.push([w,key,'overflow in details',clips]);
      if(key==='sessions'){
        const text=await dialog.innerText();
        for(const fact of ['起動許可済み（占有中）','Domainの予約','Gate解放の確認','使用中','未確認'])assert.ok(text.includes(fact),fact);
      }
      if((w===390||w===1440)&&['sessions','reviews'].includes(key))await capture(w+'-'+key+'-detail');
      await page.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden'});
      if(!await entry.evaluate(el=>el===document.activeElement))failures.push([w,key,'dialog did not restore focus']);
      return true;
    }
    try{
      try{await page.goto(server.url,{waitUntil:'domcontentloaded'});}
      catch{throw new Error('Local preview navigation did not finish.');}
      await main.locator('[data-feed=live]').waitFor();
      const atHome=new URL(page.url());
      assert.equal(atHome.origin,origin.origin);
      assert.equal(atHome.hash,'');
      assert.equal(atHome.search,'');
      assert.ok((await page.locator('body').innerText()).includes('読み取り専用'));
      const first=Number(await app.getAttribute('data-revision'));
      const stamp=scenario.display.read(scenario.scope);
      assert.equal(stamp.revision,first);
      scenario.sample();
      const changed=scenario.display.read(scenario.scope);
      assert.equal(changed.revision,first+1);
      await main.locator('[data-feed="live"][data-revision="'+changed.revision+'"]').waitFor();
      assert.ok(Number(await app.getAttribute('data-observed-at'))>=changed.observedAt);
      let dialogs=0;
      for(const [choice,mode] of themes){
        await theme(choice,mode);
        for(const [key,label] of screens){
          await navigate(label);
          await measure(label,mode);
          if(w===1440 || w===390)await capture(w+'-'+mode+'-'+key);
          if (mode==='light' && ['projects','sessions','reviews','agents'].includes(key)){
            if(await details(key))dialogs++;
          }
          if(key==='projects'){
            const content=await main.innerText();
            assert.ok(content.includes('起動許可済み（占有中）'));
            assert.ok(!content.includes('Gate：解放済み'));
          }
          if(key==='issues'){
            const field=main.getByRole('searchbox');
            await field.fill('合成試験に絶対存在しない案件99');
            assert.equal(await main.locator('.list>li>button').count(),0);
            await field.clear();
          }
          if(key==='settings'){
            const text=await main.innerText();
            for(const word of ['読み取り専用','利用不能','合成環境','revision'])assert.ok(text.includes(word),word);
          }
        }
      }
      await theme('システムに合わせる','light');
      await page.emulateMedia({colorScheme:'dark'});
      await page.locator('html[data-dark]').waitFor({state:'attached'});
      await page.emulateMedia({colorScheme:'light'});
      await page.locator('html[data-light]').waitFor({state:'attached'});
      await navigate('プロジェクト');
      const last=Number(await app.getAttribute('data-revision'));
      assert.ok(last>=first);
      assert.ok(dialogs>=2);
      assert.ok(requests.has('GET /api/v2/snapshot'));
      assert.ok(requests.has('GET /api/v2/events'));
      const privateRow=main.locator('.list>li>button').first();
      await privateRow.click();
      await page.getByRole('dialog').waitFor();
      await server.revoke();
      await page.getByText(/認証が切れました/).waitFor();
      assert.equal(await page.getByRole('dialog').count(),0);
      assert.equal(await page.locator('[data-revision]').count(),0);
      assert.equal(await page.getByRole('navigation').count(),0);
      const facts={w,h,dialogs,first,last,requests:[...requests],warnings};
      summary.push(facts);console.log(JSON.stringify(facts));
    }catch(e){console.log('stopped at width:',w,'screen:',observed.at(-1)?.label,'warnings:',warnings.length);throw e;}
    finally{await context.close();await close();}
  }
}finally{
  await browser.close();
  if(folder)await writeFile(join(folder,'layout.json'),JSON.stringify({observed,summary,failures},null,2)+'\n');
}
assert.equal(observed.length,screens.length*themes.length*profiles.length);
assert.deepEqual(failures,[]);
console.log('PASS: '+observed.length+' views + automatic system theme + keyboard + expiration');
