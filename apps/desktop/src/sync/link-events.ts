/** Main-process subscription to the relay's `link.updated` events (no keys/tokens leave here). */
import WebSocket from "ws";

export interface LinkEvent {
  event: "link.updated";
  rid?: string;
  step?: string;
  outcome?: string;
}

export interface LinkEventDeps {
  baseUrl: () => string;
  getAccessToken: () => Promise<string | null>;
  getDeviceSession: () => Promise<string>;
  onEvent: (event: LinkEvent) => void;
  log: (code: string) => void;
  retryMs?: number;
}

export function startLinkEvents(deps: LinkEventDeps): { stop(): void } {
  let stopped = false;
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = deps.retryMs ?? 500;
  const MAX_RETRY_MS = 30_000;

  const timeout = <T>(promise: Promise<T>, ms = 3_000): Promise<T> =>
    Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), ms);
        timer.unref?.();
      }),
    ]);

  const connect = async () => {
    if (stopped) return;
    try {
      const token = await timeout(deps.getAccessToken());
      if (!token) return schedule();
      const session = await timeout(deps.getDeviceSession());
      const url = `${deps.baseUrl().replace(/^http/, "ws").replace(/\/+$/, "")}/api/ws`;
      socket = new WebSocket(url, {
        headers: { authorization: `Bearer ${token}`, "x-gumply-device-session": session },
      });
      socket.on("open", () => {
        retryDelay = deps.retryMs ?? 500;
      });
      socket.on("message", (data) => {
        try {
          const event = JSON.parse(String(data)) as LinkEvent;
          if (event && event.event === "link.updated") deps.onEvent(event);
        } catch {
          // Ignore non-JSON frames.
        }
      });
      socket.on("close", () => {
        socket = null;
        schedule();
      });
      socket.on("error", () => deps.log("link_events_socket_error"));
      socket.on("unexpected-response", (_request, response) => {
        deps.log(`link_events_rejected_${response.statusCode ?? 0}`);
        response.resume();
        socket = null;
        schedule();
      });
    } catch {
      deps.log("link_events_unavailable");
      schedule();
    }
  };
  const schedule = () => {
    if (stopped || retry) return;
    const delay = retryDelay;
    retryDelay = Math.min(MAX_RETRY_MS, retryDelay * 2);
    retry = setTimeout(() => {
      retry = null;
      void connect();
    }, delay);
    retry.unref?.();
  };

  void connect();
  return {
    stop() {
      stopped = true;
      if (retry) clearTimeout(retry);
      socket?.close();
      socket = null;
    },
  };
}
