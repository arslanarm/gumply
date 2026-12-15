/**
 * #itkqkghg: the live bridge of the open vault is built asynchronously (after the vault opens and
 * links). A page can be opened before it is ready; its `sync.live.open` waits on this gate instead
 * of failing with `not_ready`. Pure, so the setup lifecycle is unit-tested without main.
 */
import type { LiveBridge } from "@gumply/sync-engine/live/live-bridge";

export interface LiveBridgeGate {
  /** Starts a new pending setup; the returned finisher resolves it once (null when it can't be live). */
  begin(): (live: LiveBridge | null) => void;
  /** The current setup promise, or an already-resolved null before any setup starts. */
  wait(): Promise<LiveBridge | null>;
  /** Forgets any pending setup (vault switch/close), resolving it as null if still open. */
  clear(): void;
}

export function createLiveBridgeGate(): LiveBridgeGate {
  let pending: Promise<LiveBridge | null> | null = null;
  let resolvePending: ((live: LiveBridge | null) => void) | null = null;
  return {
    begin() {
      let done = false;
      let resolve!: (live: LiveBridge | null) => void;
      pending = new Promise<LiveBridge | null>((doneWith) => { resolve = doneWith; });
      resolvePending = resolve;
      return (live) => {
        if (done) return;
        done = true;
        if (resolvePending === resolve) resolvePending = null;
        resolve(live);
      };
    },
    wait() {
      return pending ?? Promise.resolve(null);
    },
    clear() {
      resolvePending?.(null);
      resolvePending = null;
      pending = null;
    },
  };
}
