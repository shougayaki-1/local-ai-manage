import type { Clock } from '../ports.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import { sameLaunchIntent } from '../launch-intent.ts';
import { isTimestamp } from '../authority.ts';
import type { Inventory, ProcessIdentity } from './ports.ts';

export type Heartbeat = Readonly<{
  intent: LaunchIntent;
  process: ProcessIdentity;
  inventory: Inventory;
  pending: number;
  at: number;
}>;

export class Telemetry {
  private busy = false;

  async tick(sample: () => Promise<Heartbeat>, flush: (value: Heartbeat) => Promise<void>) {
    if (this.busy) return false;
    this.busy = true;
    try {
      await flush(await sample());
      return true;
    } finally {
      this.busy = false;
    }
  }
}

export async function observeHeartbeat(
  read: () => Promise<Heartbeat | null>, intent: LaunchIntent, identity: ProcessIdentity, clock: Clock, ttl: number,
) {
  intent = structuredClone(intent);
  identity = structuredClone(identity);
  const value = await read();
  const now = clock.now();
  if (!value?.process || !value.intent?.worktree || !Number.isSafeInteger(value.pending) || value.pending < 0
    || !value.inventory || !Array.isArray(value.inventory.members)
    || !['live', 'orphan', 'empty', 'reused', 'unknown'].includes(value.inventory.status)
    || !isTimestamp(now) || !isTimestamp(value.at) || value.at > now || now - value.at > ttl
    || !Number.isSafeInteger(ttl) || ttl < 0 || !sameLaunchIntent(intent, value.intent)
    || value.process.boot !== identity.boot || value.process.supervisor !== identity.supervisor
    || value.process.nonce !== identity.nonce || value.process.pid !== identity.pid
    || value.process.group !== identity.group) return null;
  return value;
}
