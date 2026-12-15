/**
 * #itkqkghg: the live bridge of the open vault is built asynchronously (after the vault opens and
 * links). A page can be opened before it is ready; its `sync.live.open` waits on this gate instead
 * of failing with `not_ready`. Pure, so the setup lifecycle is unit-tested without main.
 */
import type { LiveBridge } from "@gumply/sync-engine/live/live-bridge";

export interface LiveBridgeGate<T = LiveBridge> {
  /** Starts a new pending setup; the returned finisher resolves it once (null when it can't be live). */
  begin(): (live: T | null) => void;
  /** The current setup promise, or an already-resolved null before any setup starts. */
  wait(): Promise<T | null>;
  /** Forgets any pending setup (vault switch/close), resolving it as null if still open. */
  clear(): void;
}

export function createLiveBridgeGate<T = LiveBridge>(): LiveBridgeGate<T> {
  let pending: Promise<T | null> | null = null;
  let resolvePending: ((live: T | null) => void) | null = null;
  let generation = 0;
  return {
    begin() {
      const mine = ++generation;
      // A second setup (re-entry) takes over the pending promise: waiters already waiting get
      // the newest setup's bridge, and the older setup finishing late is ignored.
      if (!resolvePending) {
        pending = new Promise<T | null>((resolve) => { resolvePending = resolve; });
      }
      let done = false;
      return (live) => {
        if (done || mine !== generation) return;
        done = true;
        if (!resolvePending) return;
        const resolve = resolvePending;
        resolvePending = null;
        pending = Promise.resolve(live);
        resolve(live);
      };
    },
    wait() {
      return pending ?? Promise.resolve(null);
    },
    clear() {
      generation += 1;
      const resolve = resolvePending;
      resolvePending = null;
      pending = null;
      resolve?.(null);
    },
  };
}
