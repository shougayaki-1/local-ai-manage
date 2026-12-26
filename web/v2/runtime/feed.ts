import { historyPaths, type RuntimeSnapshot } from '../../../src/v2/runtime-status/contract.ts';
import { decodeSnapshot, maxSnapshotBytes } from '../../../src/v2/runtime-status/decode.ts';

type Link = 'loading' | 'connecting' | 'live' | 'refreshing' | 'offline' | 'invalid' | 'expired';
export type View = { link: Link; snapshot?: RuntimeSnapshot };
type Inputs = {
  fetch: (url: string, options: RequestInit) => Promise<Response>;
  stream: (url: string) => EventSource;
};
const browser: Inputs = { fetch: (url, options) => fetch(url, options), stream: url => new EventSource(url) };

// One writer to the displayed state. An SSE event never patches a partial
// projection. Reconnect via an authenticated GET rather than EventSource's
// automatic retry: a 401/403 must remove every privileged detail immediately.
export function createFeed(inputs: Inputs = browser) {
  let view: View = { link: 'loading' };
  const listeners = new Set<() => void>();
  // Hide private content on suspension but keep its monotonic floor for
  // this tab. Old GETs and events must also fail after BFCache restoration.
  let previous: RuntimeSnapshot | undefined;
  let epoch = 0, retries = 0;
  let source: EventSource | undefined, request: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
  function set(value: View) {
    view = value;
    for (const receive of listeners) receive();
  }
  function stop() {
    epoch++;
    clearTimeout(retry);
    clearTimeout(deadline);
    source?.close();
    request?.abort();
    source = undefined;
    request = undefined;
  }
  function expire() {
    stop();
    previous = undefined;
    set({ link: 'expired' });
  }
  function recover(link: 'invalid' | 'offline' | 'refreshing') {
    stop();
    const ticket = epoch;
    set({ link, snapshot: view.snapshot });
    const delay = link === 'refreshing' && retries === 0 ? 0 : Math.min(1000 * 2 ** Math.min(retries, 5), 30000);
    retries++;
    retry = setTimeout(() => { if (ticket === epoch) void sync(); }, delay);
  }
  function connect(ticket: number, snapshot: RuntimeSnapshot) {
    source = inputs.stream(historyPaths.events);
    previous = snapshot;
    // The preview emits a complete frame every 2s. The EventSource open
    // event is not proof of a healthy stream. Re-authenticate on silence.
    const watchdog = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => { if (ticket === epoch) recover('offline'); }, 15000);
    };
    watchdog();
    set({ link: 'connecting', snapshot });
    source.addEventListener('snapshot', event => {
      if (epoch !== ticket) return;
      try {
        const message: MessageEvent<string> = event as MessageEvent<string>;
        const displayed = view.snapshot!;
        if (message.data.length > maxSnapshotBytes) throw Error('Oversized message');
        const next = decodeSnapshot(JSON.parse(message.data), displayed);
        if (next.cursor !== message.lastEventId) throw Error('Cursor mismatch');
        if (next.revision > displayed.revision + 1) { recover('refreshing'); return; }
        previous = next;
        watchdog();
        retries = 0;
        set({ link: 'live', snapshot: next });
      } catch { recover('invalid'); }
    });
    source.addEventListener('expired', () => { if (ticket === epoch) expire(); });
    source.addEventListener('reset', () => { if (ticket === epoch) recover('refreshing'); });
    source.addEventListener('error', () => { if (ticket === epoch) recover('offline'); });
  }
  async function sync() {
    if (view.link === 'expired') return;
    stop();
    const ticket = epoch;
    request = new AbortController();
    deadline = setTimeout(() => { if (epoch === ticket) recover('offline'); }, 12000);
    set({ snapshot: view.snapshot, link: view.snapshot ? 'refreshing' : 'loading' });
    try {
      const response = await inputs.fetch(historyPaths.snapshot, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: request.signal,
        headers: { Accept: 'application/json' },
      });
      if (ticket !== epoch) return;
      if (response.status === 401 || response.status === 403) { expire(); return; }
      if (!response.ok) { recover('offline'); return; }
      // Refuse malformed oversized data before JSON parsing. The server
      // also caps frames; the shared decoder checks the exact UTF-8 size.
      const declared = response.headers.get('content-length');
      if (declared !== null && Number(declared) > maxSnapshotBytes) { recover('invalid'); return; }
      const raw = await response.text();
      if (ticket !== epoch) return;
      if (raw.length > maxSnapshotBytes) { recover('invalid'); return; }
      try {
        const snapshot = decodeSnapshot(JSON.parse(raw), previous);
        connect(ticket, snapshot);
      } catch { recover('invalid'); }
    } catch { if (epoch === ticket) recover('offline'); }
  }
  return {
    get: () => view,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    refresh: sync,
    expire,
    suspend() {
      stop();
      if (view.link !== 'expired') set({ link: 'loading' });
    },
    dispose() { stop(); previous = undefined; },
  };
}
