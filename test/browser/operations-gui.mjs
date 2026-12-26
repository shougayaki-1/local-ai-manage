// Actual Scheduler, SQLite, loopback transport and browser; only the agents,
// accounts and GitHub destination are synthetic. Never print the launch URL.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { actionPath, previewDiffs } from '../../src/v2/runtime-status/actions-contract.ts';
import { appliedLabel } from '../../web/v2/runtime/operation-labels.ts';
import { localPreview } from './local-preview.mjs';

const output = process.env.RUNTIME_GUI_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
const preview = localPreview(true);
const sections = {
  dashboard: 'ダッシュボード', projects: 'プロジェクト', issues: 'Issue', sessions: 'セッション',
  agents: 'エージェント', reviews: 'レビュー', settings: '設定',
};
const widths = { 1440: 900, 390: 844, 320: 568, 844: 390 };
const problems = new Set(), intents = new Set();
let browser;
try {
  const entry = await preview.launchUrl();
  browser = await chromium.launch({ executablePath: process.env.RUNTIME_GUI_CHROMIUM });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', locale: 'ja-JP' });
  const page = await context.newPage();
  let exchanges = 0, fault = false;
  const inspectPage = p => {
    p.setDefaultTimeout(12000);
    p.on('pageerror', () => problems.add('page error'));
    p.on('console', m => { if (m.type() === 'error' && !(fault && m.text().includes('401'))) problems.add('console error'); });
  };
  inspectPage(page);
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== entry.origin || url.search || url.username || url.password) {
      problems.add('external request or credentials in URL'); return route.abort();
    }
    if (request.method() === 'POST') {
      if (url.pathname === '/api/v2/bootstrap' && !exchanges) exchanges++;
      else if (url.pathname === actionPath) {
        const body = request.postDataJSON();
        if (Object.keys(body).sort().join(' ') !== 'cursor optionId requestId'
          || typeof body.requestId !== 'string' || intents.has(body.requestId)) {
          problems.add('extra authority or repeated intent'); return route.abort();
        }
        intents.add(body.requestId);
      } else { problems.add('unexpected destination'); return route.abort(); }
    } else if (request.method() !== 'GET') { problems.add('unexpected method'); return route.abort(); }
    return route.continue();
  });
  const ready = p => p.locator('[data-feed="live"][data-operation="ready"]').waitFor();
  const revision = async p => Number(await p.locator('[data-revision]').getAttribute('data-revision'));
  const button = (parent, name) => parent.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const row = (p, section, needle) => p.getByRole('region', { name: section, exact: true })
    .getByRole('button').filter({ hasText: needle });
  async function navigate(key, p = page) {
    if (p.viewportSize().width < 900) await button(p, 'ナビゲーションを開く').click();
    const name = sections[key];
    await p.getByRole('navigation').getByRole('button', { name: new RegExp('^' + name + '(?: |$)') }).click();
    await p.getByRole('heading', { name, exact: true, level: 1 }).waitFor();
    await p.evaluate(async () => { await document.fonts.ready; });
  }
  async function mode(scheme) {
    await button(page, 'テーマを切り替える').click();
    await page.getByRole('menuitem', { name: scheme === 'dark' ? 'ダーク' : 'ライト', exact: true }).click();
    await page.locator('html[data-' + scheme + ']').waitFor({ state: 'attached' });
  }
  async function fit() {
    const result = await page.evaluate(() => ({
      overflow: Math.max(document.documentElement.scrollWidth - innerWidth,
        ...[...document.querySelectorAll('.MuiDialogContent-root,.controls,.saved-diff')].map(e => e.scrollWidth - e.clientWidth)),
      unnamed: [...document.querySelectorAll('button:not([aria-label])')].filter(b => !b.textContent.trim()).length,
      labels: [...document.querySelectorAll('[role="radiogroup"]')].every(e => e.hasAttribute('aria-label')),
      localOnly: !Object.keys(localStorage).some(key => !key.startsWith('local-ai-manage-v2-') && !key.startsWith('mui-'))
        && !sessionStorage.length,
    }));
    assert.ok(result.overflow <= 1 && !result.unnamed && result.labels && result.localOnly, JSON.stringify(result));
  }
  async function size(width) {
    await page.setViewportSize({ width, height: widths[width] });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok)));
    });
  }
  async function capture(name) {
    await fit();
    if (output) await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  }
  async function recordDetail(name, widthsToCheck = [1440, 390]) {
    for (const width of widthsToCheck) {
      await size(width);
      await dialog.locator('.MuiDialogContent-root').evaluate(e => { e.scrollTop = 0; });
      await capture(name + '-' + width);
    }
    await size(1440);
  }
  async function close() {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
  async function select(section, name) {
    const control = row(page, section, name);
    await control.focus();
    await page.keyboard.press('Enter');
    await dialog.getByText('合成環境の操作', { exact: true }).waitFor();
  }
  async function apply(label, kind, p = page) {
    const current = await revision(p), count = intents.size;
    const reply = p.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === actionPath);
    const panel = p.getByRole('dialog');
    await button(panel, label).click();
    const response = await reply;
    assert.equal(response.status(), 200, kind);
    const result = await response.json();
    assert.equal(result.status, 'applied', kind + ': ' + result.status + ' (' + result.reason + ')');
    const expected = Number(result.cursor.split(':')[1]);
    assert.ok(expected > current, kind + ' must reach a later commit');
    await p.locator('[data-revision="' + expected + '"][data-operation="ready"][data-feed="live"]').waitFor();
    await panel.getByRole('status').filter({ hasText: appliedLabel[kind] }).waitFor();
    assert.equal(intents.size, count + 1, kind + ' must send exactly one intent');
    console.log('Confirmed ' + kind + ' at rev. ' + expected);
    return expected;
  }

  try { await page.goto(entry.href, { waitUntil: 'domcontentloaded' }); }
  catch { throw Error('Local bootstrap could not be opened'); }
  await ready(page);
  assert.equal(page.url() === entry.origin + '/', true);
  assert.equal(exchanges, 1);
  for (const scheme of ['light', 'dark']) {
    await mode(scheme);
    for (const width of [1440, 390]) {
      await size(width);
      for (const key of Object.keys(sections)) {
        await navigate(key);
        await capture([key, width, scheme].join('-'));
      }
      await size(1440);
    }
  }
  await mode('light');
  await navigate('dashboard');
  const running = page.getByRole('region', { name: '実行中のタスク' });
  for (const title of ['検索結果の並び順', '日付の表記']) await running.getByText(title, { exact: true }).waitFor();
  await page.getByText(/一覧の余白.*利用枠/).waitFor();
  await row(page, '待機・要確認', 'ページ移動').getByText('照合待ち', { exact: true }).waitFor();
  await page.getByText('認証期限切れ', { exact: true }).first().waitFor();
  await navigate('issues');
  await select('Issue一覧', 'メモの絞り込み');
  assert.ok(await button(dialog, '待機列に追加').isDisabled());
  await close();

  await navigate('projects');
  await select('プロジェクト一覧', 'fixture/project-6');
  await dialog.getByRole('radio', { name: /synthetic-pro.*high/ }).check();
  await recordDetail('project-choice', [1440, 390, 320, 844]);
  await apply('プロジェクトの既定値に設定', 'select_project_route');
  await close();
  await navigate('issues');
  await select('Issue一覧', 'メモの絞り込み');
  await dialog.getByRole('radio', { name: /pinned-model.*exact/ }).check();
  await recordDetail('issue-choice');
  await apply('このIssueに設定', 'select_issue_route');
  await close();

  // The second view changes a different project setting while the first
  // is reviewing a particular cursor. The pending checkbox must be reset.
  await navigate('reviews');
  await select('レビュー一覧', '見出しの修正');
  const diff = dialog.locator('.saved-diff');
  assert.equal(await diff.textContent(), previewDiffs[0].body);
  await apply('この差分を検証', 'verify');
  await dialog.getByText(/検証：合格/).waitFor();
  const checkbox = dialog.getByRole('checkbox', { name: 'この差分と検証結果を確認しました' });
  assert.ok(await button(dialog, 'この差分を承認').isDisabled());
  await checkbox.check();
  assert.ok(await button(dialog, 'この差分を承認').isEnabled());
  const peer = await context.newPage(); inspectPage(peer);
  await peer.goto(entry.origin + '/', { waitUntil: 'domcontentloaded' });
  await ready(peer); await navigate('projects', peer);
  await row(peer, 'プロジェクト一覧', 'fixture/project-6').click();
  const afterPeer = await apply('新規実行を再開', 'resume', peer);
  await page.locator('[data-revision="' + afterPeer + '"][data-operation="ready"]').waitFor();
  assert.equal(await checkbox.isChecked(), false, 'Stale human approval cannot survive a new cursor');
  assert.ok(await button(dialog, 'この差分を承認').isDisabled());
  await peer.close();
  await recordDetail('review-verified', [1440, 390, 320, 844]);
  await checkbox.focus(); await page.keyboard.press('Space');
  await apply('この差分を承認', 'approve');
  await recordDetail('review-approved');
  await apply('合成Draft PRを作成', 'publish');
  assert.equal(await dialog.getByText('未作成', { exact: true }).count(), 0);
  const publish = button(dialog, '合成Draft PRを作成');
  assert.ok(!(await publish.count()) || await publish.isDisabled());
  await recordDetail('review-published');
  await close();
  await page.reload({ waitUntil: 'domcontentloaded' }); await ready(page);
  await navigate('reviews');
  await row(page, 'レビュー一覧', '見出しの修正').getByText(/合成Draft PR作成済み/).waitFor();

  await mode('dark');
  await select('レビュー一覧', 'リンクの文言');
  assert.equal(await diff.textContent(), previewDiffs[1].body);
  await dialog.getByText(/検証：失敗/).waitFor();
  assert.equal(await checkbox.count(), 0);
  await button(dialog, '新しいセッションに引き継ぐ').click();
  await recordDetail('review-handoff');
  await apply('引き継ぎを確定', 'handoff');
  await close();

  await navigate('projects');
  await select('プロジェクト一覧', 'fixture/project-6');
  await apply('新規実行を一時停止', 'pause');
  await button(dialog, 'プロジェクトを無効にする').click();
  await apply('無効にする', 'disable');
  await apply('プロジェクトを有効にする', 'enable');
  if (await button(dialog, '新規実行を再開').count()) await apply('新規実行を再開', 'resume');
  await close();
  await navigate('issues');
  await select('Issue一覧', 'メモの絞り込み');
  await apply('待機列に追加', 'queue');
  await recordDetail('queued');
  await close();

  await navigate('sessions');
  const sessionSearch = page.getByRole('searchbox', { name: 'セッションを検索' });
  const sessionRows = page.locator('.work-rows > li');
  await sessionRows.first().waitFor();
  const target = sessionRows.filter({ hasText: '検索結果の並び順' }).getByRole('checkbox');
  await target.check();
  await sessionSearch.fill('実行中　検索結果');
  assert.equal(await sessionRows.count(), 1);
  assert.equal(await target.isChecked(), false);
  const statusFilter = page.getByRole('combobox', { name: 'セッションの状態' });
  await target.check();
  await statusFilter.selectOption('running');
  assert.equal(await target.isChecked(), false);
  await statusFilter.selectOption('completed');
  assert.equal(await sessionRows.count(), 0);
  await statusFilter.selectOption('');
  await sessionSearch.clear();
  await select('セッション一覧', '検索結果の並び順');
  await button(dialog, '実行を中止').click();
  await button(dialog, 'やめる').click();
  await button(dialog, '実行を中止').click();
  await recordDetail('cancel-confirm');
  await apply('中止を確定', 'cancel');
  await recordDetail('cancelled');
  const native = button(dialog, '同じセッションで再開');
  assert.ok(await native.isDisabled());
  await dialog.getByText('利用枠の回復を待っています。').waitFor();
  await close();
  await navigate('dashboard');
  await select('待機・要確認', 'ページ移動');
  await recordDetail('reconcile');
  await apply('終了状態を再照合', 'reconcile');
  await apply('同じセッションで再開', 'native_resume');
  await recordDetail('resumed');
  await close();

  // Losing the action session must expire the entire privileged view,
  // not keep the previous data or fall back to the static #38 fixture.
  fault = true;
  await page.route('**/api/v2/actions', route => route.fulfill({ status: 401, body: '' }), { times: 1 });
  await button(page, '最新の状態を取得').click();
  await page.getByText(/認証が切れました/).waitFor();
  assert.equal(await page.locator('[data-revision]').count(), 0);
  assert.equal(await page.getByRole('navigation').count(), 0);
  await context.close();
  assert.deepEqual([...problems], []);
  console.log('PASS: ' + intents.size + ' confirmed synthetic operations, 2 observers, 7 screens, session purge, loopback only.');
} finally {
  if (browser) await browser.close();
  await preview.close();
}
