/**
 * The device's single `/api/ws` connection (`plan/sync-live` §15.2.1).
 *
 * Owns connect/backoff, the auth + device-session headers, the 401 refresh and
 * the 403 reasons, and routes messages: JSON text to the sync triggers, binary
 * frames to the live-session relay. One socket per device; no second socket and
 * no CSP change. Subscribers attach to open/down/stop/close and binary frames.
 */
import WebSocket from "ws";
import type { DeviceSocket } from "@gumply/sync-engine/live/device-socket";
import { errorCode } from "@gumply/sync-engine/log-place";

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
  /**
   * #pqr5yrq9: how often an open socket is pinged. A socket whose far side is gone (a half-open TCP
   * connection after sleep or a network that drops packets) never closes by itself for minutes; one
   * that hasn't answered by the next ping is dropped, so the down and the reconnect follow within two
   * of these. Also the opening handshake's time limit.
   */
  heartbeatMs?: number;
  /**
   * #pqr5yrq9: the network to the server was gone for a while (no answer to a ping, a wake, or the
   * socket back after being down): requests sent into it may never be answered.
   */
  onNetworkLost?: () => void;
}

export type { DeviceSocket };

/** #pqr5yrq9: the default ping interval (a dead socket is noticed within 2 × this). */
export const HEARTBEAT_MS = 5_000;
/** #pqr5yrq9: after a wake, a socket that doesn't answer a ping within this is dropped. */
export const WAKE_PROBE_MS = 2_000;

/** The desktop's socket: the shared interface, plus what only the desktop's power events need. */
export interface DesktopDeviceSocket extends DeviceSocket {
  /**
   * #pqr5yrq9: the machine woke (resume, unlock): an open socket must answer a ping at once or is
   * dropped; a down one reconnects now, not after its backoff.
   */
  wake(): void;
}

function subscribe<T extends unknown[]>(set: Set<(...args: T) => void>, listener: (...args: T) => void): () => void {
  set.add(listener);
  return () => set.delete(listener);
}

export function startDeviceSocket(deps: DeviceSocketDeps): DesktopDeviceSocket {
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
  const heartbeatMs = deps.heartbeatMs ?? HEARTBEAT_MS;

  /** #pqr5yrq9: a ping waiting for its pong; the socket is dropped if the timer fires first. */
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  const answered = () => {
    if (probeTimer) clearTimeout(probeTimer);
    probeTimer = null;
  };
  const probe = (waitMs: number) => {
    const ws = socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    answered();
    try {
      ws.ping();
    } catch {
      // Already closing: its close event follows.
    }
    probeTimer = setTimeout(() => {
      probeTimer = null;
      if (socket !== ws) return;
      deps.log("sync_triggers_socket_silent");
      deps.onNetworkLost?.();
      // A dead connection, not a refusal: come back as soon as the network does.
      retryDelay = deps.retryMs ?? 1000;
      ws.terminate();
    }, waitMs);
  };
  /** A connect is getting its token and session (no socket yet): a wake must not start a second. */
  let connecting = false;
  const connectNow = () => {
    retryDelay = deps.retryMs ?? 1000;
    if (connecting) return;
    if (retry) clearTimeout(retry);
    retry = null;
    void connect();
  };
  /** Wall-clock time of the last heartbeat; a jump far past the interval means the machine slept. */
  let lastBeat = Date.now();
  const heartbeat = setInterval(() => {
    const now = Date.now();
    const slept = now - lastBeat > heartbeatMs * 3;
    lastBeat = now;
    if (stopped) return;
    if (slept) {
      deps.log("sync_triggers_socket_woke");
      wake();
      return;
    }
    // The last ping is still unanswered: its timer drops the socket.
    if (!probeTimer) probe(heartbeatMs);
  }, heartbeatMs);
  heartbeat.unref?.();
  const wake = () => {
    if (stopped || heldDown) return;
    // An open socket is only asked: requests waiting on a network that still works (a screen
    // unlock with no sleep) are kept, and an unanswered probe gives them up.
    if (socket && socket.readyState === WebSocket.OPEN) return probe(WAKE_PROBE_MS);
    deps.onNetworkLost?.();
    // A handshake begun before the sleep went into a network that may be gone: start again now.
    if (socket && socket.readyState === WebSocket.CONNECTING) {
      retryDelay = deps.retryMs ?? 1000;
      socket.terminate();
    }
    // Down: comes back now, not after its backoff.
    else if (!socket) connectNow();
  };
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
      connecting = true;
      let token: string | null;
      let session: string;
      try {
        token = await deps.getAccessToken();
        if (!token) return schedule();
        session = await deps.getDeviceSession();
      } finally {
        connecting = false;
      }
      if (stopped) return;
      const url = `${deps.baseUrl().replace(/^http/, "ws").replace(/\/+$/, "")}/api/ws`;
      // #pqr5yrq9: a handshake through a network that drops everything would wait for TCP to give up.
      const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}`, "x-gumply-device-session": session }, handshakeTimeout: heartbeatMs * 2 });
      socket = ws;
      ws.on("pong", () => { if (socket === ws) answered(); });
      ws.on("open", () => {
        retryDelay = deps.retryMs ?? 1000;
        refreshed401 = false;
        refreshedSession = false;
        // #pqr5yrq9: when a connection came back, for the logs of a cut or a sleep.
        if (everConnected) {
          deps.log("sync_triggers_socket_reopened");
          deps.onNetworkLost?.();
        }
        for (const listener of openListeners) listener(everConnected);
        everConnected = true;
      });
      ws.on("message", (data, isBinary) => {
        if (socket === ws) answered();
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
        if (socket === ws) answered();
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
      // The reason as a code (ECONNRESET, WS_ERR_…) or the error's name, never its text (#qh4q9byk, §1.3).
      ws.on("error", (error: Error & { code?: string }) => deps.log(`sync_triggers_socket_error:${errorCode(error)}`));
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
    wake,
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
      clearInterval(heartbeat);
      answered();
      if (retry) clearTimeout(retry);
      retry = null;
      socket?.close();
      socket = null;
    },
  };
}
