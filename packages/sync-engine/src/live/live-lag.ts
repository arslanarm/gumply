/**
 * #ew4nn2je: where a live edit's time goes, measured on each device's own clock.
 *
 * The sender logs `live_send_lag_ms:<p50>:<max>:<frames>` (local update → socket send: the outbox
 * write and encryption). The receiver logs `live_recv_lag_ms:<p50>:<max>:<frames>:<gap max>`
 * (socket receive → page apply; the gap is the longest wait between two received frames). One line
 * per kind per window, only when something was measured, so a quiet page logs nothing.
 */
/** Time and timers for live code (guidelines §2): tests pass a fake, hosts the system one. */
export interface LiveClock {
  /** Milliseconds on a monotonic clock. */
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** The system clock; a timer doesn't keep a Node process alive. */
export const systemClock: LiveClock = {
  now: () => performance.now(),
  setTimeout: (run, ms) => {
    const handle = setTimeout(run, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface LiveLagStats {
  /** One update handed to the socket, `ms` after it was typed. */
  sent(ms: number): void;
  /** One update applied, `ms` after its frame arrived at `arrivedAt` (a `clock.now()` value). */
  received(ms: number, arrivedAt: number): void;
  /** Log what is pending now and stop the timer. */
  stop(): void;
}

export interface LiveLagDeps {
  log: (code: string) => void;
  clock: LiveClock;
  windowMs?: number;
}

const percentile50 = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
};

const whole = (ms: number): number => Math.max(0, Math.round(ms));

export function liveLagStats(deps: LiveLagDeps): LiveLagStats {
  const windowMs = deps.windowMs ?? 10_000;
  let sends: number[] = [];
  let recvs: number[] = [];
  let gapMax = 0;
  let lastArrival: number | null = null;
  let timer: unknown = null;

  const flush = (): void => {
    timer = null;
    if (sends.length > 0) deps.log(`live_send_lag_ms:${percentile50(sends)}:${Math.max(...sends)}:${sends.length}`);
    if (recvs.length > 0) deps.log(`live_recv_lag_ms:${percentile50(recvs)}:${Math.max(...recvs)}:${recvs.length}:${gapMax}`);
    sends = [];
    recvs = [];
    gapMax = 0;
  };
  const arm = (): void => {
    if (timer !== null) return;
    timer = deps.clock.setTimeout(flush, windowMs);
  };

  return {
    sent(ms) {
      sends.push(whole(ms));
      arm();
    },
    received(ms, arrivedAt) {
      recvs.push(whole(ms));
      // A gap is measured within a burst of typing; the first frame after a quiet spell isn't one.
      if (lastArrival !== null && arrivedAt - lastArrival < windowMs) gapMax = Math.max(gapMax, whole(arrivedAt - lastArrival));
      lastArrival = arrivedAt;
      arm();
    },
    stop() {
      if (timer !== null) deps.clock.clearTimeout(timer);
      flush();
    },
  };
}
