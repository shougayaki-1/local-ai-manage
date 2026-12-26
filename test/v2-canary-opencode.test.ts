import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { ActionGrant, ActionKind } from '../src/v2/runtime-status/actions-contract.ts';
import { canarySlots } from '../src/v2/runtime-status/canary-catalog.ts';
import { decodeActionMenu } from '../src/v2/runtime-status/decode-actions.ts';
import { canaryScenario } from './fixtures/runtime-canary.ts';

async function staged(t: TestContext, faults: NonNullable<Parameters<typeof canaryScenario>[1]>) {
  const now = Date.now();
  const f = await canaryScenario(() => now, faults);
  t.after(() => f.close());
  const slot = canarySlots.find(s => s.ordinal === 18)!;
  const operator: ActionGrant = { ...f.scope, capabilities: f.capabilities, authorized: () => true };
  const read = () => f.display.read(f.scope);
  const menu = () => decodeActionMenu(f.actions.menu(operator), read()).actions.filter(a => a.projectId === slot.id);
  async function run(kind: ActionKind) {
    const option = menu().find(o => o.kind === kind);
    assert.ok(option, kind);
    const request = { cursor: read().cursor, optionId: option.id, requestId: randomUUID() };
    const result = await f.actions.execute(operator, request);
    if (kind === 'launch_issue') assert.deepEqual(await f.actions.execute(operator, request), result);
    return result;
  }
  for (const kind of ['register_project', 'fetch_issues', 'enqueue_issue'] as const) {
    assert.equal((await run(kind)).status, 'applied');
  }
  return { read, run, menu, metrics: f.metrics };
}

test('Canary OpenCode: only a verified and approved edit can reach the synthetic Draft once', async t => {
  const f = await staged(t, { loseDraftResponse: true });
  assert.equal((await f.run('launch_issue')).status, 'applied');
  assert.equal(f.read().tasks[0]?.attempt?.gateConfirmed, true);
  assert.equal(f.read().reviews[0]?.verification, 'unmeasured');
  assert.equal((await f.run('verify')).status, 'applied');
  assert.equal(f.read().reviews[0]?.verification, 'passed');
  assert.equal(f.menu().some(a => a.kind === 'publish'), false);
  assert.equal((await f.run('approve')).status, 'applied');
  assert.equal(f.metrics().drafts, 0);
  assert.equal((await f.run('publish')).reason, 'publication_unknown');
  assert.equal((await f.run('publish')).status, 'applied');
  assert.ok(f.read().reviews[0]?.draftPrId);
  assert.equal(f.metrics().drafts, 1);
  assert.equal(f.metrics().pushes, 1);
  assert.deepEqual(f.metrics().processes.map(p => p.calls), [['opencode:execute']]);
});

for (const openCodeFault of ['identity_changed', 'lost_prompt_reply', 'eof'] as const) {
  test('Canary OpenCode: ' + openCodeFault + ' cannot yield a candidate or replacement', async t => {
    const f = await staged(t, { openCodeFault });
    assert.equal((await f.run('launch_issue')).reason, 'reconciling');
    assert.equal((await f.run('reconcile')).reason, 'reconciling');
    assert.equal(f.read().tasks[0]?.attempt?.gateConfirmed, false);
    assert.equal(f.read().reviews.length, 0);
    assert.ok(!f.menu().some(a => ['launch_issue', 'verify', 'approve', 'publish'].includes(a.kind)));
    const { processes, pushes, drafts } = f.metrics();
    assert.equal(processes.length, 1);
    assert.equal(processes[0]?.stopped, true);
    assert.deepEqual(processes[0]?.calls, [openCodeFault === 'identity_changed' ? 'opencode:identity_changed' : 'opencode:execute']);
    assert.equal(pushes, 0);
    assert.equal(drafts, 0);
  });
}
