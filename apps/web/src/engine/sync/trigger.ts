/**
 * B10c: the browser Worker's WebSocket trigger. A browser socket cannot send
 * Authorization headers, so it mints a one-time ticket (never logged) for
 * `/api/ws?ticket=…`, reconnects with backoff and gets a fresh ticket each time.
 * Events only say "something changed"; the round still decides what to do.
 *
 * #rhvuk939: it is also the Worker's one device socket for live editing, as the desktop's
 * `ws` socket is: binary frames go to the live sessions, and they send theirs on it. A 4403
 * (device or member removed) is terminal, as on the desktop: no reconnect.
 */
import type { DeviceSocket } from "@gumply/sync-engine/live/device-socket";

export interface SyncSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: (() => void) | null;
  close(): void;
  /** Binary frames (live editing); a browser WebSocket has both. */
  send?(data: Uint8Array): void;
  binaryType?: string;
}

/** Removed from the vault or the account: the socket must not come back. */
export const CLOSE_REMOVED = 4403;

export interface SyncTriggerDeps {
  apiUrl: string;
  vaultId: string;
  getTicket: () => Promise<string>;
  /** 4401: refresh the device session/sign-in, then the next ticket is fresh. */
  onReauth: () => Promise<void>;
  onEvent: (event: unknown) => void;
  onConnection: (connected: boolean) => void;
  createSocket?: (url: string) => SyncSocket;
  setTimeout?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
  random?: () => number;
  /** A socket that stays open this long resets the reconnect backoff. */
  stableMs?: number;
  /** 4403: removed. The socket stays down for good. */
  onRemoved?: () => void;
}

export function webSocketTriggerUrl(apiUrl: string, ticket: string): string {
  const base = apiUrl.replace(/^http/i, "ws").replace(/\/+$/, "");
  return `${base}/api/ws?ticket=${encodeURIComponent(ticket)}`;
}

function listen<T extends unknown[]>(set: Set<(...args: T) => void>, listener: (...args: T) => void): () => void {
  set.add(listener);
  return () => set.delete(listener);
}

function frameBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

export class SyncSocketTrigger implements DeviceSocket {
  private socket: SyncSocket | null = null;
  private everConnected = false;
  private heldDown = false;
  private readonly binaryListeners = new Set<(data: Uint8Array) => void>();
  private readonly openListeners = new Set<(reconnected: boolean) => void>();
  private readonly downListeners = new Set<() => void>();
  private readonly stopListeners = new Set<() => void>();
  private readonly closeListeners = new Set<(code: number, reason: string) => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = false;
  /** A connect waits for its ticket (no socket yet): a wake must not start a second. */
  private connecting = false;

  constructor(private readonly deps: SyncTriggerDeps) {}

  get connected(): boolean {
    return this.socket !== null && this.active;
  }

  private active = false;

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.active = false;
    this.deps.onConnection(false);
    const clear = this.deps.clearTimeout ?? clearTimeout;
    if (this.timer) clear(this.timer);
    if (this.stableTimer) clear(this.stableTimer);
    this.timer = null;
    this.stableTimer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  private socketFactory(): (url: string) => SyncSocket {
    return this.deps.createSocket ?? ((url) => new WebSocket(url) as unknown as SyncSocket);
  }

  sendBinary(data: Uint8Array): boolean {
    if (!this.socket || !this.active || !this.socket.send) return false;
    this.socket.send(data);
    return true;
  }

  onBinary(listener: (data: Uint8Array) => void): () => void {
    return listen(this.binaryListeners, listener);
  }

  onOpen(listener: (reconnected: boolean) => void): () => void {
    return listen(this.openListeners, listener);
  }

  onDown(listener: () => void): () => void {
    return listen(this.downListeners, listener);
  }

  onStop(listener: () => void): () => void {
    return listen(this.stopListeners, listener);
  }

  onClose(listener: (code: number, reason: string) => void): () => void {
    return listen(this.closeListeners, listener);
  }

  isOpen(): boolean {
    return this.connected;
  }

  /** Test seam: drop the connection as a network failure would; the reconnect follows. */
  drop(): void {
    const socket = this.socket;
    if (!socket) return;
    socket.close();
    // A browser socket's own close event comes later; act on it now, once.
    socket.onclose?.({ code: 1006 });
  }

  /**
   * #acbkcdbh: the machine woke, the network came back, or the tab was away a while. A browser
   * socket can't be pinged, so an open one may be dead without knowing: it is replaced. One being
   * opened is given up (it may wait on a network that is gone), and a down one comes back now,
   * not after its backoff.
   */
  wake(): void {
    if (this.stopped || this.heldDown) return;
    this.drop();
    this.attempt = 0;
    if (this.timer) (this.deps.clearTimeout ?? clearTimeout)(this.timer);
    this.timer = null;
    if (!this.connecting) void this.connect();
  }

  /** #acbkcdbh: the page says the network is gone. Down now (the page says live is paused); `wake` on its return. */
  offline(): void {
    if (this.stopped) return;
    this.drop();
  }

  /** Test seam: keep the connection down until called with false. */
  holdDown(on: boolean): void {
    this.heldDown = on;
    if (on) {
      this.drop();
      return;
    }
    this.attempt = 0;
    if (this.timer) (this.deps.clearTimeout ?? clearTimeout)(this.timer);
    this.timer = null;
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.socket) return;
    if (this.heldDown) return this.scheduleReconnect();
    let ticket: string;
    this.connecting = true;
    try {
      ticket = await this.deps.getTicket();
    } catch {
      this.scheduleReconnect();
      return;
    } finally {
      this.connecting = false;
    }
    // Stopped, or a wake connected while this one waited for its ticket.
    if (this.stopped || this.socket) return;
    const socket = this.socketFactory()(webSocketTriggerUrl(this.deps.apiUrl, ticket));
    if ("binaryType" in socket) socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.active = true;
      // Reset the backoff only after the socket has stayed open: a server may
      // accept the ticket and immediately close 4401.
      const timerAt = this.deps.setTimeout ?? setTimeout;
      this.stableTimer = timerAt(() => {
        this.stableTimer = null;
        this.attempt = 0;
      }, this.deps.stableMs ?? 30_000);
      this.deps.onConnection(true);
      const reconnected = this.everConnected;
      this.everConnected = true;
      for (const listener of this.openListeners) listener(reconnected);
    };
    socket.onmessage = (message) => {
      if (this.socket !== socket) return;
      const frame = frameBytes(message.data);
      if (frame) {
        for (const listener of this.binaryListeners) listener(frame);
        return;
      }
      try {
        this.deps.onEvent(typeof message.data === "string" ? JSON.parse(message.data) : message.data);
      } catch {
        // A malformed event is ignored; the next round still reconciles.
      }
    };
    socket.onerror = () => {
      // `close` follows and owns reconnection.
    };
    socket.onclose = (event) => {
      // A socket already replaced or dropped has nothing more to say.
      if (this.socket !== socket) return;
      this.active = false;
      this.socket = null;
      if (this.stableTimer) {
        const clear = this.deps.clearTimeout ?? clearTimeout;
        clear(this.stableTimer);
        this.stableTimer = null;
      }
      this.deps.onConnection(false);
      for (const listener of this.closeListeners) listener(event.code, event.reason ?? "");
      if (this.stopped) return;
      if (event.code === CLOSE_REMOVED) {
        this.stopped = true;
        for (const listener of this.stopListeners) listener();
        this.deps.onRemoved?.();
        return;
      }
      for (const listener of this.downListeners) listener();
      if (event.code === 4401) {
        void this.reauthenticate();
        return;
      }
      this.scheduleReconnect();
    };
  }

  private async reauthenticate(): Promise<void> {
    try {
      await this.deps.onReauth();
    } catch {
      // The next ticket attempt will surface the real auth state.
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(delayMs?: number): void {
    if (this.stopped) return;
    const base = delayMs ?? Math.min(60_000, 1_000 * 2 ** this.attempt);
    const jitter = Math.floor((this.deps.random?.() ?? Math.random()) * 250);
    this.attempt += 1;
    const timerAt = this.deps.setTimeout ?? setTimeout;
    this.timer = timerAt(() => {
      this.timer = null;
      void this.connect();
    }, base + jitter);
  }
}
