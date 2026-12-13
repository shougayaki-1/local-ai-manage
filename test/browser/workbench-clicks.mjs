// Count real desktop input events, not inferred distances through source code.
// Optional comparison bundle: previous *web/v2* built against this tree's
// browser-safe additive decoders. Both clients see identical server fixtures.
// No request/response rewrite; a fresh local SQLite instance per path.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { localPreview } from './local-preview.mjs';

const output = process.env.RUNTIME_GUI_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
const previous = process.env.RUNTIME_GUI_PREVIOUS;
const browser = await chromium.launch({ executablePath: process.env.RUNTIME_GUI_CHROMIUM });
const row = (page, section, entry) => page.getByRole('region', { name: section, exact: true })
  .getByRole('button').filter({ hasText: entry });
const button = (parent, name) => parent.getByRole('button', { name, exact: true });
const ready = p => p.locator('[data-operation="ready"][data-feed="live"]');
const cases = ['single', 'ten', 'approval', 'sequence'];
const summary = [];
async function measure(key, legacy) {
  const preview = localPreview(true, legacy ? previous : undefined);
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', locale: 'ja-JP' });
  try {
    const entry = await preview.launchUrl();
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const log = [], problems = [], posts = [];
    let navigation = 0, dialogs = 0;
    await context.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== entry.origin || url.search || !['GET', 'POST'].includes(request.method())) {
        problems.push('unexpected request'); return route.abort();
      }
      if (request.method() === 'POST' && url.pathname === '/api/v2/actions') {
        posts.push(request.postDataJSON().requestId);
      }
      return route.continue();
    });
    page.on('pageerror', () => problems.push('page error'));
    await page.addInitScript(() => {
      window.comparisonClicks = 0;
      document.addEventListener('click', event => {
        if (event.isTrusted) window.comparisonClicks++;
      }, { capture: true });
    });
    try { await page.goto(entry.href, { waitUntil: 'domcontentloaded' }); }
    catch { throw Error('Could not open isolated preview'); }
    await ready(page).waitFor();
    const dialog = page.getByRole('dialog');
    const inbox = page.getByRole('region', { name: '判断待ち', exact: true });
    const scope = legacy ? dialog : inbox;
    async function click(control, label) {
      await control.click();
      log.push(label);
      assert.equal(await page.evaluate(() => window.comparisonClicks), log.length, 'one trusted click per action');
    }
    async function navigate(name) {
      const control = page.getByRole('navigation').getByRole('button', { name: new RegExp('^' + name + '(?: |$)') });
      await click(control, name);
      await page.getByRole('heading', { level: 1, name, exact: true }).waitFor();
      navigation++;
    }
    async function open(section, title) {
      await click(row(page, section, title), title);
      await dialog.waitFor();
      dialogs++;
    }
    async function close() {
      await click(button(dialog, '閉じる'), '閉じる');
      await dialog.waitFor({ state: 'hidden' });
    }
    async function act(control, label) {
      const reply = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v2/actions');
      await click(control, label);
      const response = await reply;
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.equal(result.status, 'applied', 'synthetic action must be applied');
      await page.locator('[data-operation="ready"][data-feed="live"][data-revision="' + result.cursor.split(':')[1] + '"]').waitFor();
    }
    async function capture(name) {
      if (!output) return;
      await page.evaluate(async () => { await document.fonts.ready; });
      await page.screenshot({ path: join(output, (legacy ? 'before-' : 'after-') + name + '.png'), animations: 'disabled' });
    }

    if (key === 'single' || key === 'ten') {
      await navigate('Issue');
      const candidates = row(page, 'Issue一覧', '一括テスト：');
      assert.equal(await candidates.count(), 10);
      const names = await candidates.evaluateAll(nodes => nodes.map(n => n.textContent.match(/一括テスト：[\p{L}\p{N}ー]+/u)?.[0]));
      assert.equal(new Set(names).size, 10);
      if (key === 'single') await capture('issues');
      if (legacy) {
        const count = key === 'single' ? 1 : 10;
        for (let i = 0; i < count; ++i) {
          const title = 'fixture/project-' + (8 + i) + ' #';
          await open('Issue一覧', title);
          const queue = button(dialog, '待機列に追加');
          if (!i) await capture('queue');
          await act(queue, '待機列に追加');
          if (i < count - 1) await close();
        }
      } else if (key === 'single') {
        const readyRow = page.locator('[data-ref="fixture/project-8 #101"]');
        await act(button(readyRow, '開発を依頼'), '開発を依頼');
      } else {
        await click(button(page, '実行可能な10件を選択'), '実行可能な10件を選択');
        await page.getByText('10件選択 · 実行可能 10件 · 対象外 0件', { exact: true }).waitFor();
        await capture('queue');
        await click(button(page, '10件を待機列に追加'), '10件を待機列に追加');
        await page.locator('[data-running=false]').waitFor({ timeout: 60000 });
        await capture('results');
        assert.equal(await page.locator('[data-result=applied]').count(), 10,
          await page.getByRole('region', { name: '一括操作の結果' }).innerText());
      }
      const frame = await page.evaluate(async () => (await fetch('/api/v2/snapshot')).json());
      const running = frame.projects.filter(p => p.issues.some(i => i.title?.startsWith('一括テスト：'))
        && frame.tasks.some(t => t.projectId === p.id && t.status === 'running' && !!t.attempt?.session));
      assert.equal(running.length, key === 'single' ? 1 : 10);
    } else {
      if (legacy) {
        await navigate('レビュー');
        await open('レビュー一覧', '保存ボタンの文言');
      }
      const raw = scope.locator('.saved-diff');
      assert.match(await raw.textContent(), /\+保存/);
      if (!legacy) {
        assert.ok(await raw.isHidden(), 'review must work without opening code');
        const brief = scope.getByRole('group', { name: '変更内容の解説' });
        assert.match(await brief.innerText(), /「決定」から「保存」/);
        assert.equal(await brief.locator('img').count(), 2);
      }
      const check = scope.getByRole('checkbox', { name: 'この差分と検証結果を確認しました' });
      assert.ok(await button(scope, 'この差分を承認').isDisabled());
      await click(check, '差分と検証結果の確認');
      if (key === 'approval') await capture('review');
      await act(button(scope, 'この差分を承認'), 'この差分を承認');
      if (key === 'sequence') {
        if (legacy) {
          await close();
          await open('レビュー一覧', '見出しの修正');
        }
        await act(button(scope, 'この差分を検証'), 'この差分を検証');
        if (legacy) {
          await close();
          await navigate('ダッシュボード');
          await open('待機・要確認', 'ページ移動');
        }
        await act(button(scope, '終了状態を再照合'), '終了状態を再照合');
      }
      const frame = await page.evaluate(async () => (await fetch('/api/v2/snapshot')).json());
      const task = (n) => frame.tasks.find(t => t.projectId === frame.projects.find(p => p.repository === 'fixture/project-' + n).id);
      const review = (n) => frame.reviews.find(r => r.taskId === task(n).id);
      assert.equal(review(18).approval, 'granted');
      assert.equal(review(18).independent.verdict, 'accepted');
      assert.equal(review(18).draftPrId, null);
      if (key === 'sequence') {
        assert.equal(review(2).verification, 'passed');
        assert.notEqual(review(2).approval, 'granted');
        assert.equal(task(5).attempt.gateConfirmed, true);
      }
    }
    assert.equal(posts.length, key === 'ten' ? 10 : key === 'sequence' ? 3 : 1);
    assert.equal(new Set(posts).size, posts.length);
    assert.deepEqual(problems, []);
    const result = { key, variant: legacy ? 'before' : 'after', clicks: log.length, navigation, dialogs, posts: posts.length, log };
    summary.push(result);
    console.log(JSON.stringify(result));
  } finally {
    await context.close();
    await preview.close();
  }
}

try {
  for (const key of cases) {
    await measure(key, false);
    if (previous) await measure(key, true);
  }
  if (output) await writeFile(join(output, 'clicks.json'), JSON.stringify(summary, null, 2) + '\n');
} finally { await browser.close(); }
