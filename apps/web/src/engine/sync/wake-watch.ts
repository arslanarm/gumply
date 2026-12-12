/**
 * #acbkcdbh: when the Worker's device socket may have died without saying so. A browser socket
 * can't send pings and the server sends none, so a socket killed by a sleep or a network change
 * can look open for many minutes. Three signs say "replace it":
 *
 * - The machine slept: a periodic tick finds the wall clock moved on far more than its interval.
 * - The network came back: the page forwards `online` (and `offline`, which takes it down now).
 * - The tab is visible again after being hidden a while.
 *
 * A hidden tab's timers may be throttled, so a gap seen while hidden drops nothing: a sleep is
 * longer than the hidden time, so the tab coming back visible replaces the socket then. A silent network while awake and
 * visible is still caught only by TCP.
 */

export type WakeReason = "slept" | "online" | "visible";

export interface WakeWatchDeps {
  /** Replace the socket now. */
  wake(reason: WakeReason): void;
  /** The network is gone: take the socket down now. */
  offline(): void;
  tickMs?: number;
  /** Hidden at least this long: the socket is replaced on coming back. */
  hiddenMs?: number;
  now?: () => number;
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (timer: unknown) => void;
}

export const WAKE_TICK_MS = 5_000;
export const WAKE_HIDDEN_MS = 30_000;

export class WakeWatch {
  private timer: unknown = null;
  private last = 0;
  private visible = true;
  private hiddenAt: number | null = null;

  constructor(private readonly deps: WakeWatchDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get tickMs(): number {
    return this.deps.tickMs ?? WAKE_TICK_MS;
  }

  start(): void {
    this.stop();
    this.last = this.now();
    this.timer = (this.deps.setInterval ?? ((callback, ms) => setInterval(callback, ms)))(() => this.tick(), this.tickMs);
  }

  stop(): void {
    if (this.timer !== null) (this.deps.clearInterval ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>)))(this.timer);
    this.timer = null;
  }

  /** One tick: a gap of more than twice the interval means the machine slept. */
  tick(): void {
    const now = this.now();
    const slept = now - this.last > this.tickMs * 2;
    this.last = now;
    // Hidden, its timers may be throttled: coming back visible after a while hidden says it.
    if (slept && this.visible) this.deps.wake("slept");
  }

  visibility(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    const now = this.now();
    if (!visible) {
      this.hiddenAt = now;
      return;
    }
    const away = this.hiddenAt !== null && now - this.hiddenAt >= (this.deps.hiddenMs ?? WAKE_HIDDEN_MS);
    this.hiddenAt = null;
    if (away) this.deps.wake("visible");
  }

  network(online: boolean): void {
    if (online) this.deps.wake("online");
    else this.deps.offline();
  }
}
