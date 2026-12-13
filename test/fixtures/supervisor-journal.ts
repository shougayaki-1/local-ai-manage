import { readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { sameLaunchIntent, validLaunchIntent } from '../../src/v2/launch-intent.ts';
import type { LaunchIntent } from '../../src/v2/launch-intent.ts';
import type { Delivery, RecordState, SupervisorJournal } from '../../src/v2/supervisor/ports.ts';

type Row = { state: RecordState; items: Delivery[]; acknowledged: string[] };

// Single JS isolate only. Real reopen and commit ambiguity, no production concurrency guarantee.
export function temporaryJournal(path: string) {
  const faults: { before?: (state: RecordState) => void; after?: (state: RecordState) => void } = {};
  if (!existsSync(path)) writeFileSync(path, '[]', { flag: 'wx', mode: 0o600 });
  const rows = (): Row[] => JSON.parse(readFileSync(path, 'utf8'));
  function find(intent: LaunchIntent, records = rows()) {
    if (!validLaunchIntent(intent)) throw new Error('binding');
    const row = records.find(({ state: { intent: stored } }) => stored.attemptId === intent.attemptId
      || stored.repositoryId === intent.repositoryId && stored.gateRunId === intent.gateRunId);
    if (row && !sameLaunchIntent(row.state.intent, intent)) throw new Error('binding');
    return row;
  }
  const journal: SupervisorJournal = {
    transaction(intent, action) {
      const records = rows();
      const row = find(intent, records) ?? { state: { intent }, items: [], acknowledged: [] };
      if (!records.includes(row)) records.push(row);
      const result = action({
        current: structuredClone(row.state),
        save(state) {
          const prior = row.state.decision;
          if (!sameLaunchIntent(state.intent, intent) || prior && prior.kind !== state.decision?.kind
            || prior?.kind === 'spent' && state.decision?.kind === 'spent'
            && (!isDeepStrictEqual(prior.key, state.decision.key)
              || prior.process && !isDeepStrictEqual(prior.process, state.decision.process)
              || prior.death && !isDeepStrictEqual(prior.death, state.decision.death))
            || row.state.terminal && !isDeepStrictEqual(row.state.terminal, state.terminal)) throw new Error('regression');
          row.state = structuredClone(state);
        },
        append(item) { row.items.push(structuredClone(item)); },
        acknowledge(id) {
          if (!row.items.some(item => item.id === id)) throw new Error('missing');
          if (!row.acknowledged.includes(id)) row.acknowledged.push(id);
        },
      });
      faults.before?.(row.state);
      writeFileSync(path + '.tmp', JSON.stringify(records), { mode: 0o600, flush: true });
      renameSync(path + '.tmp', path);
      faults.after?.(row.state);
      return result;
    },
    read: intent => find(intent)?.state ?? null,
    byRun: (repo, run) => rows().find(row => row.state.intent.repositoryId === repo
      && row.state.intent.gateRunId === run)?.state ?? null,
    history: intent => find(intent)?.items ?? [],
    pending(intent) {
      const row = find(intent);
      return row?.items.filter(item => !row.acknowledged.includes(item.id)) ?? [];
    },
    unresolved(repo) {
      return rows().filter(row => row.state.intent.repositoryId === repo
        && (!row.state.terminal || row.items.length !== row.acknowledged.length)).map(row => row.state.intent);
    },
  };
  return { journal, faults };
}
