/**
 * #ew4nn2je: where a live edit's time goes, measured on each device's own clock.
 *
 * The sender logs `live_send_lag_ms:<p50>:<max>:<frames>` (local update → socket send: the outbox
 * write and encryption). The receiver logs `live_recv_lag_ms:<p50>:<max>:<frames>:<gap max>`
 * (socket receive → page apply; the gap is the longest wait between two received frames). One line
 * per kind per window, only when something was measured, so a quiet page logs nothing.
 */
export interface LiveLagStats {
  /** One update handed to the socket, `ms` after it was typed. */
  sent(ms: number): void;
  /** One update applied, `ms` after its frame arrived at `arrivedAt` (a `now()` value). */
  received(ms: number, arrivedAt: number): void;
  /** Log what is pending now and stop the timer. */
  stop(): void;
}

export interface LiveLagDeps {
  log: (code: string) => void;
  now?: () => number;
  windowMs?: number;
}

const percentile50 = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)]!;
};

const whole = (ms: number): number => Math.max(0, Math.round(ms));

export function liveLagStats(deps: LiveLagDeps): LiveLagStats {
  const now = deps.now ?? (() => Date.now());
  const windowMs = deps.windowMs ?? 10_000;
  let sends: number[] = [];
  let recvs: number[] = [];
  let gapMax = 0;
  let lastArrival: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    timer = null;
    if (sends.length > 0) deps.log(`live_send_lag_ms:${percentile50(sends)}:${Math.max(...sends)}:${sends.length}`);
    if (recvs.length > 0) deps.log(`live_recv_lag_ms:${percentile50(recvs)}:${Math.max(...recvs)}:${recvs.length}:${gapMax}`);
    sends = [];
    recvs = [];
    gapMax = 0;
  };
  const arm = (): void => {
    if (timer) return;
    timer = setTimeout(flush, windowMs);
    (timer as { unref?: () => void }).unref?.();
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
      if (timer) clearTimeout(timer);
      flush();
    },
  };
}
