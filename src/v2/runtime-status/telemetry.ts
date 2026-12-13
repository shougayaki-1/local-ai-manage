/**
 * One acquisition and at most one unacknowledged write. A second tick
 * coalesces with the outstanding promise, even after the sensor finished.
 * No timer queues data, retries recursively or spawns another consumer.
 */
export class TelemetryPump<T> {
  readonly #read: () => Promise<T>;
  readonly #commit: (sample: T) => Promise<void>;
  #pending: Promise<void> | null = null;
  #closed = false;

  constructor(read: () => Promise<T>, commit: (sample: T) => Promise<void>) {
    this.#read = read;
    this.#commit = commit;
  }

  tick(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('telemetry_closed'));
    this.#pending ??= Promise.resolve().then(this.#read).then(this.#commit).finally(() => { this.#pending = null; });
    return this.#pending;
  }

  async close() {
    this.#closed = true;
    await this.#pending;
  }
}
