/**
 * B10c: the browser Worker's WebSocket trigger. A browser socket cannot send
 * Authorization headers, so it mints a one-time ticket (never logged) for
 * `/api/ws?ticket=…`, reconnects with backoff and gets a fresh ticket each time.
 * Events only say "something changed"; the round still decides what to do.
 */
export interface SyncSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: (() => void) | null;
  close(): void;
}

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
}

export function webSocketTriggerUrl(apiUrl: string, ticket: string): string {
  const base = apiUrl.replace(/^http/i, "ws").replace(/\/+$/, "");
  return `${base}/api/ws?ticket=${encodeURIComponent(ticket)}`;
}

export class SyncSocketTrigger {
  private socket: SyncSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = false;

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

  private async connect(): Promise<void> {
    if (this.stopped || this.socket) return;
    let ticket: string;
    try {
      ticket = await this.deps.getTicket();
    } catch {
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) return;
    const socket = this.socketFactory()(webSocketTriggerUrl(this.deps.apiUrl, ticket));
    this.socket = socket;
    socket.onopen = () => {
      this.active = true;
      // Reset the backoff only after the socket has stayed open: a server may
      // accept the ticket and immediately close 4401.
      const timerAt = this.deps.setTimeout ?? setTimeout;
      this.stableTimer = timerAt(() => {
        this.stableTimer = null;
        this.attempt = 0;
      }, this.deps.stableMs ?? 30_000);
      this.deps.onConnection(true);
    };
    socket.onmessage = (message) => {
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
      this.active = false;
      this.socket = null;
      if (this.stableTimer) {
        const clear = this.deps.clearTimeout ?? clearTimeout;
        clear(this.stableTimer);
        this.stableTimer = null;
      }
      this.deps.onConnection(false);
      if (this.stopped) return;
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
