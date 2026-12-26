import type { RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import {
  decodeDetail, detailBytes, detailHeader, detailPath, detailRequest, type DetailView,
} from '../../../src/v2/runtime-status/detail-contract.ts';

type Result = { status: 'ready'; view: DetailView } | { status: 'expired' | 'unavailable' };

// Bound the stream itself, including a response without a Content-Length.
async function readBody(response: Response) {
  if (!response.body || Number(response.headers.get('content-length')) > detailBytes
    || response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
    await response.body?.cancel();
    throw Error('detail_unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let input = '', bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(input + decoder.decode());
      bytes += value.byteLength;
      if (bytes > detailBytes) throw Error('detail_unavailable');
      input += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel(); }
}

export async function readSessionDetail(frame: RuntimeSnapshot, taskId: string, signal: AbortSignal,
  previous?: DetailView, request: typeof fetch = fetch): Promise<Result> {
  try {
    const target = detailRequest(frame, taskId);
    const response = await request(detailPath, {
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      headers: { Accept: 'application/json', [detailHeader]: JSON.stringify(target) },
    });
    if (response.status === 401 || response.status === 403) return { status: 'expired' };
    if (response.status !== 200) return { status: 'unavailable' };
    const view = decodeDetail(await readBody(response), target, frame);
    if (signal.aborted || previous?.cursor === view.cursor && JSON.stringify(view) !== JSON.stringify(previous))
      return { status: 'unavailable' };
    // A new cursor can advance verification or append events. It cannot
    // change an event already observed in this attempt's retained suffix.
    if (previous?.attemptId === view.attemptId) {
      if (previous.taskId !== view.taskId || previous.sessionId !== view.sessionId
        || previous.accountId !== view.accountId || previous.projectId !== view.projectId
        || view.omitted + view.events.length < previous.omitted + previous.events.length)
        return { status: 'unavailable' };
      for (const event of previous.events) {
        if (event.sequence <= view.omitted) continue;
        const row = view.events[event.sequence - view.omitted - 1];
        if (!row || row.kind !== event.kind || row.occurredAt !== event.occurredAt || row.summary !== event.summary)
          return { status: 'unavailable' };
      }
    }
    return { status: 'ready', view };
  } catch { return { status: 'unavailable' }; }
}
