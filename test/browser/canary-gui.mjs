// Synthetic browser operator only, not a real decision. No external origin,
// URL fragment, session, request body or free-form Agent text is recorded.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { canarySlots } from '../../src/v2/runtime-status/canary-catalog.ts';
import { actionPath } from '../../src/v2/runtime-status/actions-contract.ts';
import { statusPaths } from '../../src/v2/runtime-status/contract.ts';
import { openStatusServer } from '../../src/v2/runtime-status/server.ts';
import { canaryScenario } from '../fixtures/runtime-canary.ts';

const output = process.env.RUNTIME_GUI_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
const faults = { holdProof: true, loseDraftResponse: true };
const fixture = await canaryScenario(Date.now, faults);
// Delay only the HTTP acknowledgement. The original operator grant, command
// validation and synthetic scheduler still handle every mutation.
let interrupt;
const actions = {
  menu: grant => fixture.actions.menu(grant),
  async execute(grant, command) {
    const pause = interrupt;
    if (pause) {
      const option = fixture.actions.menu(grant)?.actions.find(o => o.id === command.optionId);
      if (pause.claimed || command.cursor !== pause.cursor || command.optionId !== pause.optionId
        || option?.kind !== 'launch_issue' || !option.available || option.taskId !== pause.target.task
        || option.issueId !== pause.target.issue || option.projectId !== pause.target.id) {
        problems.add('unexpected command during launch');
        pause.committed.resolve({ status: 'rejected' });
        return { status: 'rejected', reason: 'stale', cursor: null };
      }
      pause.claimed = true;
    }
    const result = await fixture.actions.execute(grant, command);
    if (pause) {
      pause.committed.resolve(result);
      await pause.resume.promise;
    }
    return result;
  },
};
const server = await openStatusServer({ ...fixture, actions, intervalMs: 350, webRoot: 'dist/runtime' });
const problems = new Set(), requests = new Set();
const current = () => fixture.display.read(fixture.scope);
let browser, dropNextStream = false, dropped = 0, streams = 0;
try {
  browser = await chromium.launch({ executablePath: process.env.RUNTIME_GUI_CHROMIUM });
  const context = await browser.newContext({ locale: 'ja-JP', reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', () => problems.add('page error'));
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== server.origin || url.search || url.username || url.password || !['GET', 'POST'].includes(request.method())) {
      problems.add('unexpected destination'); return route.abort();
    }
    if (url.pathname === statusPaths.events) {
      if (dropNextStream) {
        dropNextStream = false;
        dropped++;
        return route.abort('connectionclosed');
      }
      streams++;
    }
    if (request.method() === 'POST' && url.pathname !== '/api/v2/bootstrap') {
      if (url.pathname !== actionPath) { problems.add('unexpected command'); return route.abort(); }
      const body = request.postDataJSON();
      if (Object.keys(body).sort().join() !== 'cursor,optionId,requestId' || requests.has(body.requestId)) {
        problems.add('invalid command'); return route.abort();
      }
      requests.add(body.requestId);
    }
    return route.continue();
  });
  const ready = () => page.locator('[data-feed=live][data-operation=ready][data-revision="' + current().revision + '"]').waitFor();
  const button = (parent, name) => parent.getByRole('button', { name, exact: true });
  const panel = page.getByRole('region', { name: '判断材料と操作', exact: true });
  const dialog = page.getByRole('dialog');
  const row = title => page.locator('li[data-ref]').filter({ hasText: title });
  async function capture(file) {
    await page.evaluate(async () => { await document.fonts.ready; });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    if (output) await page.screenshot({ path: join(output, file + '.png'), animations: 'disabled' });
  }
  async function navigate(name) {
    if (page.viewportSize().width < 900) await button(page, 'ナビゲーションを開く').click();
    await page.getByRole('navigation').getByRole('button', { name: new RegExp('^' + name + '(?: |$)') }).click();
    await page.getByRole('heading', { level: 1, name, exact: true }).waitFor();
  }
  async function send(parent, name, reason = null) {
    const rev = current().revision, sent = requests.size;
    const reply = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === actionPath);
    await button(parent, name).click();
    const response = await reply;
    assert.equal(response.status(), 200, name);
    const result = await response.json();
    assert.equal(result.status, reason ? 'held' : 'applied', name + ': ' + result.reason);
    assert.equal(result.reason, reason, name);
    assert.equal(current().cursor, result.cursor);
    assert.ok(current().revision > rev);
    await ready();
    assert.equal(requests.size, sent + 1);
  }
  async function register(n) {
    await navigate('プロジェクト');
    const candidate = row('fixture/project-' + n).filter({ has: page.getByText('fixture/project-' + n, { exact: true }) });
    await send(candidate, 'プロジェクトを登録');
    await send(candidate, 'Issueを取得');
    await navigate('Issue');
  }
  async function interruptLaunch() {
    const sent = requests.size;
    const target = canarySlots.find(slot => slot.ordinal === 2);
    const before = current();
    const task = () => current().tasks.find(t => t.id === target.task
      && t.projectId === target.id && t.issueId === target.issue);
    assert.equal(task().attempt, null);
    assert.deepEqual(fixture.metrics().processes, []);
    const menu = fixture.actions.menu({ ...fixture.scope, capabilities: fixture.capabilities, authorized: () => true });
    assert.equal(menu.cursor, before.cursor);
    const launches = menu.actions.filter(o => o.kind === 'launch_issue' && o.available
      && o.projectId === target.id && o.issueId === target.issue && o.taskId === target.task);
    assert.equal(launches.length, 1);
    const pause = { target, cursor: menu.cursor, optionId: launches[0].id, claimed: false,
      committed: Promise.withResolvers(), resume: Promise.withResolvers() };
    function checkWorker(id) {
      assert.deepEqual(fixture.metrics().processes, [{ repositoryId: target.repositoryId, attempt: id,
        stopped: true, calls: ['app-server:observe', 'app-server:execute'] }]);
      assert.deepEqual(current().tasks.filter(t => t.attempt).map(t => t.id), [target.task]);
    }
    interrupt = pause;
    let timer, attempt, cursor;
    try {
      await button(dialog, 'この設定で合成実行').click();
      const result = await Promise.race([
        pause.committed.promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Launch did not settle')), 15000); }),
      ]);
      assert.equal(result.status, 'held');
      assert.equal(result.reason, 'reconciling');
      cursor = result.cursor;
      assert.equal(current().cursor, cursor);
      assert.notEqual(cursor, before.cursor);
      attempt = task().attempt;
      checkWorker(attempt.id);
      assert.equal(attempt.reservation, 'reconciling');
      assert.equal(attempt.gateConfirmed, false);
      await page.reload({ waitUntil: 'domcontentloaded' });
    } finally {
      clearTimeout(timer);
      interrupt = undefined;
      pause.resume.resolve();
    }
    await ready();
    await button(panel, '終了状態を再照合').waitFor();
    assert.equal(requests.size, sent + 1);
    assert.equal(current().cursor, cursor);
    assert.deepEqual(task().attempt, attempt);
    assert.equal(current().reviews.length, 0);
    checkWorker(attempt.id);
    for (const name of ['この設定で合成実行', 'この差分を検証', 'この差分を承認']) {
      assert.equal(await button(page, name).count(), 0);
    }
    faults.holdProof = false;
    await send(panel, '終了状態を再照合');
    const settled = task().attempt;
    assert.equal(settled.id, attempt.id);
    assert.equal(settled.gateConfirmed, true);
    assert.equal(settled.reservation, 'released');
    assert.equal(settled.pendingReports, 0);
    assert.equal(current().reviews.find(r => r.taskId === target.task).verification, 'unmeasured');
    checkWorker(attempt.id);
  }
  async function run(title) {
    const item = row(title).filter({ has: page.locator('strong').filter({ hasText: new RegExp('^' + (title === '次のIssue' ? '次のIssue：保存ボタンの文言' : title) + '$') }) });
    await send(item, '待機列に追加');
    await button(item, '実行設定を確認').click();
    await dialog.getByText(/合成実行のみ/).waitFor();
    if (title === '見出しの修正') {
      await send(dialog, '高');
      await capture('canary-02-route');
      await interruptLaunch();
    } else {
      await send(dialog, 'この設定で合成実行');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await navigate('ダッシュボード');
      const decision = page.locator('.decision-open').filter({ hasText: title });
      if ((await decision.getAttribute('aria-pressed') ?? await decision.getAttribute('aria-expanded')) !== 'true') await decision.click();
    }
    await send(panel, 'この差分を検証');
  }
  async function accept(title) {
    const brief = panel.getByRole('group', { name: '変更内容の解説' });
    assert.match(await brief.innerText(), /合成例.*AIは未接続/);
    assert.ok(await button(panel, 'この差分を承認').isDisabled());
    if (title === '見出しの修正') {
      assert.match(await brief.innerText(), /「メモ」から「メモ一覧」/);
      await capture('canary-03-review');
      await panel.getByRole('checkbox').check();
      // Discard the document and its SSE subscription; never post a decision on reconnect.
      const sent = requests.size, subscribed = streams;
      dropNextStream = true;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready();
      assert.equal(dropped, 1);
      assert.ok(streams > subscribed);
      assert.ok(await button(panel, 'この差分を承認').isDisabled());
      assert.equal(requests.size, sent);
      assert.equal(current().reviews[0].approval, 'pending');
      assert.equal(fixture.metrics().drafts, 0);
    }
    await panel.getByRole('checkbox').check();
    await send(panel, 'この差分を承認');
    const before = fixture.metrics().drafts;
    await send(panel, '合成Draft PRを作成', 'publication_unknown');
    assert.equal(fixture.metrics().drafts, before + 1);
    assert.equal(current().reviews.filter(r => r.draftPrId).length, before);
    if (title === '見出しの修正') {
      await capture('canary-04-response-loss');
      const cursor = current().cursor, sent = requests.size, pushes = fixture.metrics().pushes;
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ready();
      await button(panel, '合成Draft PRの結果を照合').waitFor();
      assert.equal(await button(panel, '合成Draft PRを作成').count(), 0);
      await navigate('Issue');
      await row('次のIssue').first().waitFor();
      assert.equal(await button(row('次のIssue'), '待機列に追加').count(), 0);
      await navigate('ダッシュボード');
      assert.equal(requests.size, sent);
      assert.equal(current().cursor, cursor);
      assert.equal(fixture.metrics().pushes, pushes);
      assert.equal(fixture.metrics().drafts, before + 1);
    }
    await send(panel, '合成Draft PRの結果を照合');
    assert.equal(fixture.metrics().drafts, before + 1);
    assert.equal(current().reviews.filter(r => r.draftPrId).length, before + 1);
  }
  try { await page.goto(server.url, { waitUntil: 'domcontentloaded' }); }
  catch { throw Error('Could not bootstrap synthetic canary'); }
  await ready();
  assert.equal(page.url() === server.origin + '/', true);
  assert.equal(current().tasks.length, 0);
  assert.equal(fixture.metrics().processes.length, 0);
  await navigate('プロジェクト');
  await capture('canary-01-projects');
  await register(2);
  await capture('canary-01-issues');
  assert.equal(await button(row('次のIssue'), '待機列に追加').count(), 0);
  await run('見出しの修正');
  await accept('見出しの修正');
  await navigate('Issue');
  await capture('canary-05-follow-up');
  await run('次のIssue');
  assert.equal(current().reviews.some(r => !r.draftPrId && r.independent), false);
  assert.equal(fixture.metrics().processes.length, 2);

  await page.setViewportSize({ width: 390, height: 844 });
  await register(18);
  await run('保存ボタンの文言');
  await capture('canary-06-phone');
  await accept('保存ボタンの文言');
  await page.setViewportSize({ width: 1440, height: 900 });
  await register(7);
  await run('リンクの文言');
  assert.match(await panel.innerText(), /戻るる/);
  assert.equal(await panel.getByRole('checkbox').count(), 0);
  await capture('canary-07-rejected');
  await send(panel, '修正を依頼');
  assert.equal(fixture.metrics().drafts, 2);
  assert.equal(fixture.metrics().pushes, 2);
  assert.deepEqual(fixture.metrics().processes.map(p => p.calls), [
    ['app-server:observe', 'app-server:execute'], ['app-server:observe', 'app-server:execute'],
    ['opencode:execute'], ['exec:observe', 'exec:preflight', 'exec:execute'],
  ]);
  await register(0);
  await run('共有枠の確認 A');
  for (const [ordinal, title, reason, text] of [
    [1, '共有枠の確認 B', 'quota_wait', '利用枠を確認'], [4, '認証の確認', 'auth_error', '認証状況を確認'],
  ]) {
    await register(ordinal);
    const target = row(title);
    await send(target, '待機列に追加');
    await button(target, text).waitFor();
    const project = current().projects.find(p => p.repositoryId === String(101 + ordinal));
    const task = current().tasks.find(t => t.projectId === project.id);
    assert.equal(task.waitReason, reason);
    assert.equal(task.attempt, null);
    assert.equal(fixture.metrics().processes.length, 5);
  }
  await capture('canary-08-wait');
  assert.equal(current().tasks.length, 7);
  assert.equal(requests.size, 38, 'two reloads must not add commands');
  assert.deepEqual([...problems], []);
  console.log('Canary: 6 repositories / 5 attempts / 2 reconciled fake Drafts / 1 rejected diff / 1 dropped SSE / 2 blocked / ' + requests.size + ' explicit commands');
} finally {
  await browser?.close();
  await server.close();
  fixture.close();
}
