// Dedicated UI and loopback, simulated controller only. No account, provider,
// GitHub API or actual worker. Never record a fragment, grant or cookie.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { isPilotRequest, pilotPath } from '../../src/v2/self-host/gui-contract.ts';
import { openPilotServer } from '../../src/v2/self-host/gui-server.ts';
import { glossaryPath, glossaryRepository } from '../../src/v2/self-host/scope.ts';

const output = process.env.RUNTIME_GUI_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.RUNTIME_GUI_CHROMIUM });

async function exercise(loss) {
  let frame = { schemaVersion: 1, source: 'self_host', generation: randomUUID(), revision: 1,
    repository: glossaryRepository, file: glossaryPath, issueNumber: 100, observedAt: Date.now(),
    phase: 'locked', reason: 'approval_required', requestAvailable: false, task: null, model: 'fixture-model', effort: 'high' };
  let submitted = 0;
  const server = await openPilotServer({
    view: () => frame,
    async request(input, authorized) {
      submitted++;
      assert.equal(authorized(), true);
      assert.equal(input.revision, frame.revision);
      assert.equal(input.generation, frame.generation);
      frame = { ...frame, revision: 4, phase: 'submitted', requestAvailable: false, reason: 'already_requested' };
      if (loss) throw Error('provider-diagnostic-must-not-appear');
      return frame;
    },
  }, { webRoot: 'dist/pilot' });
  const ctx = await browser.newContext({ locale: 'ja-JP', colorScheme: loss ? 'dark' : 'light', reducedMotion: 'reduce',
    viewport: loss ? { width: 390, height: 844 } : { width: 1280, height: 850 } });
  const problems = new Set();
  let requests = 0;
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', () => problems.add('client error'));
    await ctx.route('**/*', route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== server.origin || url.search || !['GET', 'POST'].includes(req.method())) {
        problems.add('unexpected destination'); return route.abort();
      }
      if (req.method() === 'POST' && url.pathname !== '/api/v2/bootstrap') {
        if (url.pathname !== pilotPath || !isPilotRequest(req.postDataJSON())) {
          problems.add('unexpected command'); return route.abort();
        }
        requests++;
      }
      return route.continue();
    });
    async function capture(name) {
      await page.evaluate(async () => { await document.fonts.ready; });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      if (output) await page.screenshot({ path: join(output, name + (loss ? '-mobile' : '-desktop') + '.png'), fullPage: true });
    }
    const check = page.getByRole('checkbox');
    const submit = page.getByRole('button', { name: 'この1件を依頼', exact: true });
    const refresh = page.getByRole('button', { name: '状態を更新', exact: true });
    const wait = n => page.locator('main[data-revision="' + n + '"]').waitFor();
    try { await page.goto(server.url, { waitUntil: 'domcontentloaded' }); }
    catch { throw Error('pilot bootstrap failed'); }
    await wait(1);
    assert.equal(page.url() === server.origin + '/', true);
    assert.equal(await check.count(), 0);
    await page.getByText('この実行に必要な許可がありません。').waitFor();
    frame = { ...frame, revision: 2, requestAvailable: true, phase: 'ready', reason: null };
    await refresh.click();
    await wait(2);
    assert.ok(await submit.isDisabled());
    await check.check();
    await capture('pilot-request');
    frame = { ...frame, revision: 3 };
    await refresh.click();
    await wait(3);
    assert.equal(await check.isChecked(), false);
    assert.ok(await submit.isDisabled());
    assert.equal(requests, 0);
    await check.check();
    await submit.click();
    await wait(4);
    assert.equal(await check.count(), 0);
    assert.equal(await submit.count(), 0);
    if (loss) await page.getByText(/依頼への応答を確認できません/).waitFor();
    assert.doesNotMatch(await page.locator('main').innerText(), /provider-diagnostic/);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await wait(4);
    assert.equal(await check.count(), 0);
    frame = { ...frame, revision: 5, phase: 'running', reason: null,
      task: { status: 'running', attempt: randomUUID(), session: randomUUID(), checkpoint: null } };
    await wait(5); // passive committed refresh, no command
    frame = { ...frame, revision: 6, phase: 'review_required', reason: 'awaiting_review',
      task: { ...frame.task, status: 'approval_required', checkpoint: randomUUID() } };
    await refresh.click();
    await wait(6);
    await page.getByText(frame.task.checkpoint).waitFor();
    await capture('pilot-review');
    server.revoke();
    await refresh.click();
    await page.getByText(/接続が失効/).waitFor();
    assert.doesNotMatch(await page.locator('main').innerText(), /fixture-model|runtime-glossary|Attempt/);
    assert.equal(submitted, 1);
    assert.equal(requests, 1);
    assert.deepEqual([...problems], []);
  } finally { await ctx.close(); await server.close(); }
}
try {
  await exercise(false);
  await exercise(true);
  console.log('Pilot UI (fake controller): desktop/mobile, scope, stale confirmation reset, committed state, lost response without replay, revocation.');
} finally { await browser.close(); }
