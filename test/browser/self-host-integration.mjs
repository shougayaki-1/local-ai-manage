// Real local controller, Scheduler, SQLite and authenticated browser transport.
// The fake ports in pilotFixture never contact accounts, GitHub or a real Worker.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { SelfHostController } from '../../src/v2/self-host/controller.ts';
import { isPilotRequest, pilotPath } from '../../src/v2/self-host/gui-contract.ts';
import { openPilotServer } from '../../src/v2/self-host/gui-server.ts';
import { query } from '../fixtures/scheduler.ts';
import { pilotFixture } from '../fixtures/self-host-pilot.ts';

const engines = { chromium, webkit };
const requested = (process.env.PILOT_GUI_BROWSERS ?? 'chromium,webkit').split(',');
for (const name of requested) {
  const engine = engines[name];
  assert.ok(engine === chromium || engine === webkit);
  test(name + ': browser request → durable pilot → one simulated Worker → read-only reopen', { timeout: 60_000 }, async t => {
    const f = await pilotFixture(t);
    const session = { id: randomUUID(), revision: 1, taskId: f.spec.scope.taskId, createdBy: f.spec.attemptId,
      nativeId: 'fixture-private-resume-handle', namespace: f.spec.sessionNamespace, route: f.spec.route,
      worktree: f.spec.worktree, status: 'active' };
    f.controls.progress = [{ version: 1, sequence: 1, occurredAt: f.source.clock.now(),
      attemptId: f.spec.attemptId, kind: 'session', session }];
    const checkpointId = randomUUID();
    const executablePath = process.env['RUNTIME_GUI_' + name.toUpperCase()];
    const browser = await engine.launch({ executablePath });
    const context = await browser.newContext({
      locale: 'ja-JP', reducedMotion: 'reduce', serviceWorkers: 'block',
      viewport: name === 'webkit' ? { width: 390, height: 844 } : { width: 1280, height: 850 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const problems = new Set();
    const requests = [];
    let controller = f.controller;
    let server = await openPilotServer(controller, { webRoot: 'dist/pilot' });
    let completed = false;
    const open = async () => {
      try { await page.goto(server.url, { waitUntil: 'domcontentloaded' }); }
      catch { throw Error('pilot bootstrap failed'); }
      await page.locator('main[data-revision="' + controller.view().revision + '"]').waitFor();
      assert.equal(page.url() === server.origin + '/', true);
    };
    try {
      page.on('pageerror', () => problems.add('client error'));
      await context.route('**/*', route => {
        const req = route.request(), uri = new URL(req.url());
        if (uri.origin !== server.origin || uri.search || !['GET', 'POST'].includes(req.method())) {
          problems.add('unexpected destination'); return route.abort();
        }
        if (req.method() === 'POST' && uri.pathname !== '/api/v2/bootstrap') {
          if (uri.pathname !== pilotPath || !isPilotRequest(req.postDataJSON()) || requests.length) {
            problems.add('unexpected command'); return route.abort();
          }
          requests.push(req.postDataJSON());
        }
        return route.continue();
      });
      await open();
      const confirm = page.getByRole('checkbox');
      const refresh = page.getByRole('button', { name: '状態を更新', exact: true });
      const submit = page.getByRole('button', { name: 'この1件を依頼', exact: true });
      assert.equal(await confirm.count(), 0);
      assert.equal(controller.view().phase, 'locked');
      await controller.enable(); // separate simulated local operator, never an HTTP action
      await controller.observeCapacity();
      const offered = controller.view();
      assert.equal(offered.phase, 'ready');
      await refresh.click();
      await confirm.waitFor();
      assert.ok(await submit.isDisabled());
      assert.equal(f.controls.spawn, 0);
      await confirm.check();
      const delivered = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === pilotPath);
      await submit.click();
      const response = await delivered;
      assert.equal(response.status(), 200);
      const receipt = await response.json();
      assert.ok(receipt.revision > offered.revision && !receipt.requestAvailable);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].revision, offered.revision);
      assert.equal(requests[0].generation, offered.generation);
      await f.source.waitForLaunch(f.spec.attemptId).promise;
      assert.equal(f.controls.spawn, 1);
      await page.getByText('タスク：実行中', { exact: true }).waitFor();
      assert.equal(controller.view().task?.status, 'running');
      assert.deepEqual(query(join(f.connection.isolatedRoot, 'request.sqlite'), 'SELECT request, phase FROM pilot_request'),
        [{ request: requests[0].requestId, phase: 'dispatched' }]);
      await refresh.click();
      await page.getByText(f.spec.attemptId, { exact: true }).waitFor();
      await page.getByText(session.id, { exact: true }).waitFor();
      assert.equal(await submit.count(), 0);
      f.candidate();
      f.controls.proof = false;
      f.source.finish(f.spec, { kind: 'candidate', checkpointId });
      completed = true;
      await assert.rejects(controller.seal(f.work.site, f.work.site.base));
      f.controls.proof = true;
      let observed = false;
      for (let i = 0; i < 50 && !observed; ++i) {
        await controller.observeExit();
        observed = query(f.path, 'SELECT state FROM launches')
          .some(row => JSON.parse(row.state).terminal?.kind === 'exit_confirmed');
        if (!observed) await new Promise(resolve => setImmediate(resolve));
      }
      assert.ok(observed);
      // Simulated independent local actor in the disposable fixture, not a UI operation.
      const head = f.work.commit();
      const result = await controller.seal(f.work.site, head);
      assert.equal(result.checkpoint.id, checkpointId);
      assert.equal(result.artifact.head, head);
      await refresh.click();
      await page.getByRole('heading', { name: '成果の確認待ち', exact: true }).waitFor();
      await page.getByText(checkpointId, { exact: true }).waitFor();
      assert.equal(controller.view().phase, 'review_required');
      const position = controller.position();
      await server.close();
      await controller.close();
      controller = new SelfHostController(f.connection, position);
      server = await openPilotServer(controller, { webRoot: 'dist/pilot' });
      await open();
      await page.getByText(f.spec.attemptId, { exact: true }).waitFor();
      await page.getByText(session.id, { exact: true }).waitFor();
      await page.getByText(checkpointId, { exact: true }).waitFor();
      assert.doesNotMatch(await page.locator('main').innerText(), /fixture-private-resume-handle/);
      assert.equal(controller.view().phase, 'review_required');
      assert.equal(await submit.count(), 0);
      assert.equal(await confirm.count(), 0);
      assert.equal(requests.length, 1);
      assert.equal(f.controls.spawn, 1);
      assert.deepEqual(query(f.path, 'SELECT active FROM dispatches'), [{ active: 0 }]);
      assert.deepEqual(query(f.path, 'SELECT confirmed FROM attempts'), [{ confirmed: 1 }]);
      assert.deepEqual(query(f.path, 'SELECT 1 FROM inbox WHERE processed=0'), []);
      assert.deepEqual(query(f.path, 'SELECT 1 FROM deliveries WHERE ack=0'), []);
      assert.deepEqual([...problems], []);
    } finally {
      if (f.controls.spawn && !completed) f.source.finish(f.spec, { kind: 'interrupted' });
      await context.close();
      await browser.close();
      await server.close();
      await controller.close();
    }
  });
}
