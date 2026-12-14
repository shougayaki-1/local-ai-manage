import { decodePilot, pilotPath, type PilotRequest, type PilotView } from '../../../src/v2/self-host/gui-contract.ts';

export type PilotState = Readonly<{
  link: 'loading' | 'online' | 'posting' | 'offline' | 'expired';
  frame?: PilotView;
  offered?: boolean;
  notice?: 'superseded' | 'uncertain';
}>;

// Whole committed snapshots only. One timer, one read at a time. A suspended
// tab drops its authority; no resume, refresh or timer can ever post.
export function createPilotFeed(transport = fetch) {
  const listeners = new Set<() => void>();
  let state: PilotState = { link: 'loading' };
  let previous: PilotView | undefined;
  let proof: string | null = null;
  let notice: PilotState['notice'];
  let attempted = false;
  let current: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function show(next: PilotState) {
    state = next;
    for (const listener of listeners) listener();
  }
  function clear() {
    clearTimeout(timer);
    current?.abort();
    current = undefined;
  }

  async function getOrSubmit(command?: PilotRequest) {
    if (state.link === 'expired' || state.link === 'posting') return;
    const key = proof;
    clear();
    const session = new AbortController();
    current = session;
    if (command) {
      proof = null;
      attempted = true;
      notice = 'uncertain';
      show({ link: 'posting', frame: state.frame });
    }
    try {
      const result = await transport(pilotPath, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([session.signal, AbortSignal.timeout(10000)]),
        ...(command ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pilot-CSRF': key! },
          body: JSON.stringify(command) } : { method: 'GET' }),
      });
      if (session !== current) return;
      if (result.status === 401 || (!command && result.status === 403)) {
        proof = null; previous = undefined;
        show({ link: 'expired', notice });
        return;
      }
      if (command && [403, 409, 429].includes(result.status)) notice = 'superseded';
      if (result.status !== 200 || !result.headers.get('content-type')?.startsWith('application/json')) throw Error();
      const raw: unknown = await result.json();
      if (session !== current) return;
      const frame = decodePilot(raw, previous);
      if (command && (frame.revision <= command.revision || frame.requestAvailable)) throw Error();
      previous = frame;
      if (command) notice = undefined;
      proof = !attempted && frame.requestAvailable ? result.headers.get('x-pilot-csrf') : null;
      const offered = proof !== null && /^[A-Za-z0-9_-]{43}$/.test(proof);
      show({ link: 'online', frame, offered, notice });
      timer = setTimeout(refresh, 3000);
    } catch {
      if (session !== current) return;
      proof = null;
      show({ link: 'offline', notice });
      if (command) void refresh(); // lost response: re-read, do not replay
    }
  }

  function refresh() { return getOrSubmit(); }
  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh,
    submit(shown: PilotView) {
      if (state.link !== 'online' || !state.offered || !proof || attempted
        || shown.generation !== state.frame?.generation || shown.revision !== state.frame.revision) return;
      return getOrSubmit({ requestId: crypto.randomUUID(), generation: shown.generation, revision: shown.revision });
    },
    suspend() {
      clear();
      proof = null;
      if (state.link !== 'expired') show({ link: 'loading' });
    },
  };
}
