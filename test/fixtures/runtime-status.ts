import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { Scheduler, type Dispatch } from '../../src/v2/scheduler/index.ts';
import { audit, short, syntheticSources } from './scheduler.ts';
import { checkpoint, id } from './owned.ts';

// Scripted controller fixture, not an HTTP command path. All authority,
// admission, proof collection and settlement use the ordinary Scheduler.
export async function scenario(clock = Date.now) {
  const source = await syntheticSources({ slots: 4, providerSlots: 4 }, clock);
  const { entries, a, b, c, accounts, controls, services, policy } = source;
  const titles = ['共有枠で実行中', '共有枠の空き待ち', 'レビュー待ち', '独立枠で実行中', '再認証待ち', '終了の照合待ち', '一時停止中'];
  const seal = { ...checkpoint, attemptId: c.plan.attemptId, scope: c.plan.scope, worktree: c.plan.worktree };
  const fixture = Scheduler.synthetic(policy, { ...services, feed: {
    async seal(channel, key) {
      assert.equal(channel.intent.attemptId, c.plan.attemptId);
      assert.equal(key, seal.id);
      return { ...channel, checkpoint: seal };
    },
  } }, entries.map((entry, index) => ({
    project: entry.project, spec: entry.plan, title: titles[index]!, alias: '合成 ' + String.fromCharCode(65 + index),
    initialTask: entry.task, account: accounts.snapshot(entry.profileId), runtime: entry.runtime,
  })));
  const { scheduler, display } = fixture;
  const scope = { projects: entries.map(e => e.project.id), accounts: entries.map(e => e.account.id) };
  const live = new Map<typeof a, Extract<Dispatch, { kind: 'committed' }>>();
  let closed = false;

  async function close() {
    if (closed) return;
    closed = true;
    try {
      for (const entry of live.keys()) source.finish(entry.plan);
      await Promise.allSettled([...live.values()].map(result => result.done));
    } finally { fixture.close(); }
  }

  async function start(entry: typeof a) {
    const { plan } = entry;
    const header = { version: 1 as const, occurredAt: clock(), attemptId: plan.attemptId };
    const index = entries.indexOf(entry);
    controls.progress = [
      { ...header, sequence: 1, kind: 'session', session: { id: id<'session'>(2200 + index), revision: 1,
        taskId: entry.task.id, createdBy: plan.attemptId, nativeId: 'private-session-' + index,
        namespace: plan.sessionNamespace, route: plan.route, worktree: plan.worktree, status: 'active' } },
      { ...header, sequence: 2, kind: 'progress', messageRef: 'not-for-display' },
    ];
    const result = await scheduler.dispatch(entry.ticket, note());
    assert.equal(result.kind, 'committed', result.kind === 'hold' ? result.reason : undefined);
    const launched = await Promise.race([source.waitForLaunch(plan.attemptId).promise, result.done]);
    assert.equal(launched, undefined);
    live.set(entry, result);
    // Do not assume that activation and a committed session are simultaneous.
    for (let i = 0; i < 200; ++i) {
      const task = display.read(scope).tasks.find(t => t.id === entry.task.id);
      if (task?.attempt?.session?.progressEvents === 1) return result;
      await setImmediate();
    }
    throw new Error('fixture_session_unavailable');
  }

  function note() {
    const at = clock();
    return { ...audit, eventAt: at, observedAt: at };
  }

  try {
    for (const observation of [...a.samples, ...c.samples]) {
      scheduler.observe({ observation, remaining: observation.poolId === short ? 1 : 8, source: 'official' });
    }
    for (const item of entries.slice(0, -1)) await scheduler.control(item.repo, 'resume', note());
    await scheduler.setPaused(false, note());
    await start(a);
    const wait = await scheduler.dispatch(b.ticket, note());
    assert.equal(wait.kind, 'hold');
    assert.equal(wait.reason, 'capacity');

    const review = await start(c);
    source.finish(c.plan, { kind: 'candidate', checkpointId: seal.id });
    live.delete(c);
    const completed = await review.done;
    if (completed.kind === 'hold') assert.equal((await scheduler.recover(review.intent, note())).kind, 'settled');

    await start(entries[3]!);
    const unresolved = entries[5]!;
    const recovery = await start(unresolved);
    controls.proof = false;
    source.finish(unresolved.plan);
    live.delete(unresolved);
    const unknown = await recovery.done;
    controls.proof = true;
    assert.equal(unknown.kind, 'hold');
    let sequence = 1;
    // A new, trusted synthetic observation through the accepted quota API;
    // never modify display rows, issue grants, or publish pre-commit data.
    function sample() {
      const observedAt = clock();
      scheduler.observe({ observation: { ...c.samples[0]!, observedAt, sequence: ++sequence,
        validUntil: observedAt + 60_000 }, remaining: 7, source: 'official' });
    }
    return { scheduler, display, scope, close, sample };
  } catch (error) {
    await close();
    throw error;
  }
}
