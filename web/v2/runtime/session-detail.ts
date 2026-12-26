import type { RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import {
  copyTarget, decodeDetail, detailBytes, detailHeader, detailPath, detailRequest, type DetailView,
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

export function checkDeadline(frame: RuntimeSnapshot, taskId: string, view?: DetailView) {
  const brief = frame.reviews.find(r => r.taskId === taskId)?.brief;
  return view?.taskId === taskId && view.cursor === frame.cursor && brief?.status === 'verified'
    && view.verification.copyTarget === brief.id && copyTarget(frame, taskId) === brief.id ? brief.validUntil : 0;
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
    // Expiring review materials can remove only this optional projection
    // without changing a commit. Keep every other same-cursor check intact.
    const now = Date.now();
    if (view.verification.copyTarget && checkDeadline(frame, taskId, view) <= now) delete view.verification.copyTarget;
    const prior = previous?.verification.copyTarget && checkDeadline(frame, taskId, previous) <= now
      ? { ...previous, verification: { ...previous.verification, copyTarget: undefined } } : previous;
    if (signal.aborted || prior?.cursor === view.cursor && JSON.stringify(view) !== JSON.stringify(prior))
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
