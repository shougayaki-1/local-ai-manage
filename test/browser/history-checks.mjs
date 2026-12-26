import assert from 'node:assert/strict';
import { controlScenario } from '../fixtures/runtime-controls.ts';
import { detailPath } from '../../src/v2/runtime-status/detail-contract.ts';

// Reuse the authenticated preview and local-only route guard. Keep the
// observer clock fixed so the browser must enforce expiry independently.
export async function historyChecks(launch) {
  const now = Date.now();
  const f = await controlScenario(() => now, {}, { workbench: true });
  try {
    const frame = f.display.read(f.scope);
    const expires = frame.reviews.find(r => r.verification === 'passed').independent.validUntil;
    for (const materials of [false, true]) {
      const control = await launch(f, materials ? f.capabilities : ['pause']);
      const { page, commands, server } = control;
      let reads = 0;
      page.on('request', req => { if (new URL(req.url()).pathname === detailPath) ++reads; });
      try {
        await page.getByRole('navigation').getByRole('button', { name: /^セッション(?: |$)/ }).click();
        const dialog = page.getByRole('dialog');
        const report = dialog.getByRole('region', { name: '実行記録の詳細' });
        const check = report.getByRole('region', { name: '保存済みの合成検証' });
        async function open(title) {
          await page.locator('.work-description').filter({ has: page.getByText(title, { exact: true }) }).click();
          await dialog.getByRole('button', { name: '実行記録の詳細を見る' }).click();
          await report.waitFor();
        }
        await open('リンクの文言');
        assert.match(await report.innerText(), /対象差分の検証に失敗/);
        if (materials) {
          assert.match(await check.innerText(), /link\.txt[\s\S]*copy-check.*不一致/);
          assert.doesNotMatch(await report.innerText(), /action\.txt/);
        } else assert.equal(await check.count(), 0);
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'detached' });
        await open('保存ボタンの文言');
        assert.match(await report.innerText(), /対象差分の検証に合格/);
        if (materials) {
          assert.match(await check.innerText(), /action\.txt[\s\S]*copy-check.*文言と一致/);
          assert.doesNotMatch(await report.innerText(), /link\.txt/);
          await report.getByRole('combobox').selectOption('progress');
          await page.clock.setFixedTime(new Date(expires));
          await check.waitFor({ state: 'detached' });
          assert.match(await report.innerText(), /対象差分の検証に合格/);
          assert.doesNotMatch(await report.innerText(), /copy-check|artifact-integrity|action\.txt/);
          assert.equal(await report.getByRole('combobox').inputValue(), 'progress');
        } else assert.equal(await check.count(), 0);
        assert.equal(reads, 2);
        assert.equal(commands.length, 0);
        server.revoke();
        await page.getByText(/認証が切れました/).waitFor();
        assert.equal(await page.locator('[aria-label="実行記録の詳細"]').count(), 0);
      } finally { await control.close(); }
    }
  } finally { await f.close(); }
}
