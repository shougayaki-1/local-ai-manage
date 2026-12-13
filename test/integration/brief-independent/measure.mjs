// Run twice: unchanged Stage 5 and current product. One explicit decision only.
import {dashboard,launch,target,artifactFolder,exactBody} from './harness.mjs';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
const dir=artifactFolder();
const browser=await launch();
const evidence=[];
try{
  for(const width of [1440,390]){
    const {f,page,panel,approve,checkbox,stats,close,clicks}=await dashboard(browser,{width});
    try{
      const first=target(f.read());
      assert.equal(first.approval,'pending');
      assert.equal(first.verification,'passed');
      assert.equal(first.independent.verdict,'accepted');
      const bound=f.menu().actions.find(a=>a.kind==='approve'&&a.taskId===first.taskId);
      assert.equal(bound?.diff?.body,exactBody);
      assert.equal(await panel.getAttribute('data-next'),'approve');
      assert.equal(await checkbox.isChecked(),false);
      assert.equal(await approve.isDisabled(),true);
      assert.equal(stats.post,0);
      const visible=(await panel.innerText()).replaceAll(/\s+/g,' ');
      await page.screenshot({path:dir+'/'+width+'-initial.png'});
      await panel.screenshot({path:dir+'/'+width+'-decision.png'});
      const metrics=f.metrics();
      await checkbox.click();
      assert.equal(await approve.isEnabled(),true);
      assert.equal(stats.post,0);
      assert.equal(target(f.read()).approval,'pending');
      const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v2/actions'&&r.request().method()==='POST');
      await approve.click();
      const result=await response;
      assert.equal(result.status(),200);
      assert.equal((await result.json()).status,'applied');
      const final=target(f.read());
      assert.equal(final.approval,'granted');
      assert.equal(final.draftPrId,null);
      assert.deepEqual(f.metrics(),metrics);
      assert.equal(await clicks(),2);
      assert.deepEqual(stats,{outside:0,post:1,navigation:0,scriptErrors:0,bootstrap:1,csp:true});
      const record={width,target:first.diff.head,clicks:await clicks(),...stats,visible,approval:final.approval};
      evidence.push(record);console.log(JSON.stringify(record));
    } finally { await close(); }
  }
  writeFileSync(dir+'/measure.json',JSON.stringify({chromium:browser.version(),evidence},null,2)+'\n');
} finally {await browser.close();}
