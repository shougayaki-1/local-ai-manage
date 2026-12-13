/** Preflight observations for an explicitly disposable exercise.
 * This does not create a LaunchIntent, transfer ownership, or enable a port.
 * Callers must still use AccountManager, Scheduler, Supervision and Publication. */
export type ExerciseTarget = Readonly<{
  exerciseId: string;
  repoId: string;
  worktreeId: string;
  ownerEpoch: number;
  accountId: string;
  authGeneration: number;
  model: string;
  effort: string;
  inputStamp: string;
}>;

export type ObservationWindow = Readonly<{ at: number; until: number }>;
type LiveObservation = Readonly<{ value: 'live' | 'unknown'; scope?: string }>;
export type ServiceObservation = (Readonly<{
  value: 'fixture';
  scope: string;
  window: ObservationWindow;
  codex: Readonly<{
    officialProtocol: 'app-server' | 'exec';
    status: 'verified' | 'login-status-only' | 'expired' | 'unavailable';
    accountId: string;
    authGeneration: number;
    model: string;
    effort: string;
  }>;
  worker: Readonly<{
    synthetic: boolean;
    launchLocked: boolean;
    descendants: 'none' | 'still-running' | 'unknown';
    outflow: 'bounded' | 'overloaded' | 'unknown';
  }>;
  custody: Readonly<{
    repoId: string;
    worktreeId: string;
    ownerEpoch: number;
    v1Excluded: boolean;
    sessionBinding: 'fresh' | 'matched' | 'unverified';
    inputStamp: string;
  }>;
  remote: Readonly<{
    repoId: string;
    synthetic: boolean;
    scope: 'same' | 'revoked' | 'unknown';
    receipt: 'none' | 'verified' | 'unreconciled';
  }>;
  storage: Readonly<{
    synthetic: boolean;
    inputStamp: string;
    coordinatedBackup: 'same-generation' | 'unknown' | 'mismatch';
    restored: 'exact' | 'untested' | 'failed';
  }>;
}>) | LiveObservation;

/** Implementations are passed in. No network, process, key, or DB can be
 * opened by this module. A live observation can never qualify here. */
export interface PreparationProbe {
  readonly kind: 'disposable-exercise';
  inspect(target: ExerciseTarget): Promise<ServiceObservation>;
}

export type ReadinessBlocker = 'invalid-target' | 'not-a-fixture' | 'unavailable' | 'stale-observation'
  | 'auth-unverified' | 'account-or-route-drift' | 'worker-unreconciled' | 'legacy-pressure-unverified'
  | 'ownership-unverified' | 'session-unverified' | 'external-unreconciled' | 'restore-unverified';
export type ReadinessReport = Readonly<{
  state: 'fixture-ready' | 'blocked';
  blockers: readonly ReadinessBlocker[];
  grantsExecution: false;
  liveActivation: 'not-permitted';
}>;
const report = (blockers: readonly ReadinessBlocker[]): ReadinessReport => Object.freeze({
  state: blockers.length ? 'blocked' : 'fixture-ready',
  blockers: Object.freeze([...blockers]),
  grantsExecution: false,
  liveActivation: 'not-permitted',
});
const opaque = (x: unknown) => typeof x === 'string'
  && x.length > 0 && x.length <= 180 && /^[A-Za-z0-9][A-Za-z0-9_./:-]*$/.test(x);
const integer = (x: unknown) => Number.isSafeInteger(x) && (x as number) >= 0;

export async function exerciseReadiness(input: ExerciseTarget, probe: PreparationProbe,
  clock: () => number): Promise<ReadinessReport> {
  if (!input || !opaque(input.exerciseId) || !opaque(input.repoId) || !opaque(input.worktreeId) || !opaque(input.accountId)
    || !opaque(input.model) || !opaque(input.effort) || !opaque(input.inputStamp)
    || !integer(input.authGeneration) || !integer(input.ownerEpoch)) return report(['invalid-target']);
  if (probe?.kind !== 'disposable-exercise') return report(['not-a-fixture']);
  // Copy the expected identity across the asynchronous observation. The
  // adapter cannot change the target in place while a check is in progress.
  const target = Object.freeze({ ...input });
  try {
    const claim = await probe.inspect(target);
    if (claim?.value !== 'fixture') return report(['not-a-fixture']);
    const s = structuredClone(claim);
    const now = clock();
    if (!integer(now) || !integer(s.window?.at) || !integer(s.window?.until)
      || s.window.at > now || s.window.until <= now) return report(['stale-observation']);
    if (s.scope !== target.exerciseId || s.worker?.synthetic !== true
      || s.remote?.synthetic !== true || s.storage?.synthetic !== true)
      return report(['not-a-fixture']);

    const fail: ReadinessBlocker[] = [];
    if (s.codex?.status !== 'verified' || !['app-server', 'exec'].includes(s.codex.officialProtocol))
      fail.push('auth-unverified');
    if (s.codex?.accountId !== target.accountId || s.codex?.authGeneration !== target.authGeneration
      || s.codex?.model !== target.model || s.codex?.effort !== target.effort) fail.push('account-or-route-drift');
    if (s.worker?.launchLocked !== true || s.worker?.descendants !== 'none') fail.push('worker-unreconciled');
    if (s.worker?.outflow !== 'bounded') fail.push('legacy-pressure-unverified');
    if (s.custody?.repoId !== target.repoId || s.custody?.worktreeId !== target.worktreeId
      || s.custody?.ownerEpoch !== target.ownerEpoch || s.custody?.v1Excluded !== true
      || s.custody?.inputStamp !== target.inputStamp) fail.push('ownership-unverified');
    if (s.custody?.sessionBinding !== 'fresh' && s.custody?.sessionBinding !== 'matched') fail.push('session-unverified');
    if (s.remote?.repoId !== target.repoId || s.remote?.scope !== 'same'
      || (s.remote?.receipt !== 'verified' && s.remote?.receipt !== 'none')) fail.push('external-unreconciled');
    if (s.storage?.inputStamp !== target.inputStamp || s.storage?.coordinatedBackup !== 'same-generation'
      || s.storage?.restored !== 'exact') fail.push('restore-unverified');
    return report(fail);
  } catch {
    // In particular, do not return the transport error object or copy
    // credentials, provider output, paths or logs into the GUI.
    return report(['unavailable']);
  }
}
