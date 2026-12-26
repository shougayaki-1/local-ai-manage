import assert from 'node:assert/strict';
import test from 'node:test';
import { capabilitySamples } from './fixtures/capability-samples.ts';

test('the four isolated discovery ports distinguish an explicit veto from omitted observations', async () => {
  const report = await capabilitySamples();
  assert.equal(report.source, 'synthetic-discovery');
  assert.equal(new Set(report.attempts.map(a => a.attemptId)).size, 4);
  const rows = report.attempts.map(a => [a.agent, a.effort, ...a.findings.map(f => f.status)]);
  assert.deepEqual(rows, [
    ['codex', 'high', 'supported', 'supported', 'supported', 'supported'],
    ['claude_code', null, 'supported', 'supported', 'supported', 'unsupported'],
    ['opencode', 'high', 'supported', 'unsupported', 'supported', 'unsupported'],
    ['antigravity', 'high', 'supported', 'supported', 'supported', 'unknown'],
  ]);
  for (const row of report.attempts) {
    assert.deepEqual(row.findings.map(f => f.operation), ['execute', 'native_resume', 'cancel', 'steer']);
  }
  assert.deepEqual(report.attempts.at(-1)!.findings.at(-1), { operation: 'steer', status: 'unknown', reason: 'missing' });
  assert.doesNotMatch(JSON.stringify(report), /credential|evidenceRef|binaryIdentity|namespace|subject|billingScope|home/i);
  assert.deepEqual(await capabilitySamples(), report);
});
