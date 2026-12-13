import type { RuntimeSnapshot } from './contract.ts';
import { decodeSnapshot } from './decode.ts';

export interface SubscriptionSink {
  write(frame: string): boolean;
  end(frame: string): void;
  destroy(): void;
}

type Dependencies = {
  sink: SubscriptionSink;
  authorized(): boolean;
  read(): RuntimeSnapshot;
  continuous(cursor: string, until: number): boolean;
  previousId?: string;
};

/**
 * Only full frames, never patches. A live subscriber can safely coalesce
 * several commits into one frame. An unverifiable reconnect instead receives
 * reset and must re-fetch. A blocked transport has zero extra queued frames.
 */
export class StatusStream {
  readonly #source: Dependencies;
  #last?: RuntimeSnapshot;
  #closed = false;
  #blockedSince: number | null = null;

  constructor(source: Dependencies) { this.#source = source; }

  get closed() { return this.#closed; }

  expire() {
    if (this.#closed) return;
    if (this.#blockedSince === null) this.#finish('expired');
    else this.#abort();
  }

  drain() { this.#blockedSince = null; }

  #finish(event: 'expired' | 'reset') {
    this.#closed = true;
    this.#source.sink.end('event: ' + event + '\ndata: {}\n\n');
  }

  #abort() {
    this.#closed = true;
    this.#source.sink.destroy();
  }

  tick(at = performance.now()) {
    if (this.#closed) return;
    const { sink, authorized, read, continuous, previousId } = this.#source;
    try {
      if (!authorized()) return this.expire();
      if (this.#blockedSince !== null) {
        if (at - this.#blockedSince >= 10_000) this.#abort();
        return;
      }
      const frame = decodeSnapshot(read(), this.#last);
      if (!this.#last && previousId !== undefined && !continuous(previousId, frame.revision)) return this.#finish('reset');
      const message = 'event: snapshot\nid: ' + frame.cursor + '\ndata: ' + JSON.stringify(frame) + '\n\n';
      if (!authorized()) return this.expire();
      this.#last = frame;
      if (!sink.write(message)) this.#blockedSince = at;
    } catch {
      if (this.#closed || this.#blockedSince !== null) this.#abort();
      else this.#finish('reset');
    }
  }
}
