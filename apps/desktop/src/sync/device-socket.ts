/**
 * The device's single `/api/ws` connection (`plan/sync-live` §15.2.1).
 *
 * Owns connect/backoff, the auth + device-session headers, the 401 refresh and
 * the 403 reasons, and routes messages: JSON text to the sync triggers, binary
 * frames to the live-session relay. One socket per device; no second socket and
 * no CSP change. Subscribers attach to open/down/stop/close and binary frames.
 */
import WebSocket from "ws";

export type AuthError = "signed_out" | "not_allowlisted" | "device_removed";

export interface DeviceSocketDeps {
  baseUrl: () => string;
  getAccessToken: () => Promise<string | null>;
  getDeviceSession: (force?: boolean) => Promise<string>;
  onAuthError?: (error: AuthError) => void;
  /** A JSON text message (e.g. `vault.updated`). */
  onText: (text: string) => void;
  log: (code: string) => void;
  retryMs?: number;
  maxRetryMs?: number;
}

export interface DeviceSocket {
  /** Send one binary WebSocket frame. Returns false when the socket is not open. */
  sendBinary(data: Uint8Array): boolean;
  /** Subscribe to binary frames; returns an unsubscribe function. */
  onBinary(listener: (data: Uint8Array) => void): () => void;
  /** Open, with `reconnected` true after the first successful connection. */
  onOpen(listener: (reconnected: boolean) => void): () => void;
  /** The socket went down (closed or a transient rejection); a poll may start. */
  onDown(listener: () => void): () => void;
  /** Terminal: no reconnect (signed out, not allowlisted, device removed). */
  onStop(listener: () => void): () => void;
  /** A real close with its WebSocket close code and reason. */
  onClose(listener: (code: number, reason: string) => void): () => void;
  isOpen(): boolean;
  /** Test/transport seam: drop the connection as a network failure would (the reconnect follows). */
  drop(): void;
  /** Test seam: keep the connection down (no reconnect) until called with false. */
  holdDown?(on: boolean): void;
  stop(): void;
}

function subscribe<T extends unknown[]>(set: Set<(...args: T) => void>, listener: (...args: T) => void): () => void {
  set.add(listener);
  return () => set.delete(listener);
}

export function startDeviceSocket(deps: DeviceSocketDeps): DeviceSocket {
  let stopped = false;
  /** Test seam: kept down, as with no network, until let go. */
  let heldDown = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let socket: WebSocket | null = null;
  let retryDelay = deps.retryMs ?? 1000;
  let everConnected = false;
  let refreshed401 = false;
  let refreshedSession = false;
  const binaryListeners = new Set<(data: Uint8Array) => void>();
  const openListeners = new Set<(reconnected: boolean) => void>();
  const downListeners = new Set<() => void>();
  const stopListeners = new Set<() => void>();
  const closeListeners = new Set<(code: number, reason: string) => void>();

  const down = () => { for (const listener of downListeners) listener(); };
  const terminal = () => { for (const listener of stopListeners) listener(); };

  const schedule = () => {
    if (stopped || retry) return;
    const delay = retryDelay;
    retryDelay = Math.min(deps.maxRetryMs ?? 60_000, retryDelay * 2);
    retry = setTimeout(() => {
      retry = null;
      void connect();
    }, delay + Math.floor(Math.random() * Math.min(1000, delay / 2)));
  };

  const connect = async () => {
    if (stopped) return;
    if (heldDown) return schedule();
    try {
      const token = await deps.getAccessToken();
      if (!token) return schedule();
      const session = await deps.getDeviceSession();
      const url = `${deps.baseUrl().replace(/^http/, "ws").replace(/\/+$/, "")}/api/ws`;
      const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, "x-gumply-device-session": session } });
      socket = ws;
      ws.on("open", () => {
        retryDelay = deps.retryMs ?? 1000;
        refreshed401 = false;
        refreshedSession = false;
        for (const listener of openListeners) listener(everConnected);
        everConnected = true;
      });
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          const bytes = Buffer.isBuffer(data)
            ? data
            : Array.isArray(data)
              ? Buffer.concat(data)
              : Buffer.from(data as ArrayBuffer);
          const frame = new Uint8Array(bytes);
          for (const listener of binaryListeners) listener(frame);
          return;
        }
        deps.onText(String(data));
      });
      ws.on("close", (code, reason) => {
        socket = null;
        const text = String(reason ?? "");
        for (const listener of closeListeners) listener(code, text);
        // 4403: a removed member/device is terminal (M1); do not reconnect.
        if (code === 4403) {
          terminal();
          return;
        }
        down();
        schedule();
      });
      ws.on("error", () => deps.log("sync_triggers_socket_error"));
      ws.on("unexpected-response", (_req, res) => {
        deps.log(`sync_triggers_rejected_${res.statusCode ?? 0}`);
        socket = null;
        if (res.statusCode === 403) {
          let raw = "";
          res.on("data", (chunk: Buffer) => { raw += String(chunk); });
          res.on("end", () => {
            let code = "";
            try { code = String((JSON.parse(raw) as { error?: unknown }).error ?? ""); } catch { code = ""; }
            if (code === "device_session_required" && !refreshedSession) {
              refreshedSession = true;
              void deps.getDeviceSession(true).then(() => schedule(), () => {
                deps.log("sync_triggers_signed_out");
                deps.onAuthError?.("signed_out");
                terminal();
              });
              return;
            }
            if (code === "device_session_required") {
              deps.log("sync_triggers_device_removed");
              deps.onAuthError?.("device_removed");
              terminal();
              return;
            }
            if (code === "unknown_account") {
              deps.log("sync_triggers_signed_out");
              deps.onAuthError?.("signed_out");
              terminal();
              return;
            }
            deps.log("sync_triggers_refused");
            deps.onAuthError?.("not_allowlisted");
            terminal();
          });
          return;
        }
        res.resume();
        if (res.statusCode === 401 && !refreshed401) {
          refreshed401 = true;
          void deps.getAccessToken().then((token) => {
            if (token) schedule();
            else {
              deps.log("sync_triggers_signed_out");
              deps.onAuthError?.("signed_out");
              terminal();
            }
          });
          return;
        }
        if (res.statusCode === 401) {
          deps.log("sync_triggers_signed_out");
          deps.onAuthError?.("signed_out");
          terminal();
          return;
        }
        down();
        schedule();
      });
    } catch {
      deps.log("sync_triggers_unavailable");
      down();
      schedule();
    }
  };

  void connect();
  return {
    sendBinary(data: Uint8Array) {
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(data, { binary: true });
      return true;
    },
    onBinary(listener) {
      return subscribe(binaryListeners, listener);
    },
    onOpen(listener) {
      return subscribe(openListeners, listener);
    },
    onDown(listener) {
      return subscribe(downListeners, listener);
    },
    onStop(listener) {
      return subscribe(stopListeners, listener);
    },
    onClose(listener) {
      return subscribe(closeListeners, listener);
    },
    isOpen() {
      return socket !== null && socket.readyState === WebSocket.OPEN;
    },
    drop() {
      socket?.terminate();
    },
    holdDown(on: boolean) {
      heldDown = on;
      if (on) {
        socket?.terminate();
        return;
      }
      retryDelay = deps.retryMs ?? 1000;
      if (retry) clearTimeout(retry);
      retry = null;
      if (!socket) void connect();
    },
    stop() {
      stopped = true;
      if (retry) clearTimeout(retry);
      retry = null;
      socket?.close();
      socket = null;
    },
  };
}
