/** W2: the watcher, the vault.updated socket and the fallback poll. No UI. */
import { isAbsolute, relative, resolve } from "node:path";
import WebSocket from "ws";

export interface SyncTriggerDeps {
  root: () => string | null;
  vaultId: () => string | undefined;
  appliedSeq?: () => Promise<number>;
  onAuthError?: (error: "signed_out" | "not_allowlisted" | "device_removed") => void;
  /** H2: a 4403 close asks the host to re-check every shared binding once. */
  onForbiddenClose?: () => void;
  /** A1: a vault.members event asks the host to refresh display names. */
  onMembers?: (vaultId: string) => void;
  /** U8: a new invitation for this account (id only; no keys). */
  onInvite?: (inviteId: string) => void;
  store: { onExternalActivity(listener: (path: string) => void): () => void };
  run: () => Promise<{ retryAt?: string } | void>;
  baseUrl: () => string;
  getAccessToken: () => Promise<string | null>;
  getDeviceSession: (force?: boolean) => Promise<string>;
  log: (code: string) => void;
  watcherMs?: number;
  pollMs?: number;
  retryMs?: number;
  maxRetryMs?: number;
}

export function startSyncTriggers(deps: SyncTriggerDeps): { stop(): void } {
  let stopped = false;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;
  let socket: WebSocket | null = null;
  let retryDelay = deps.retryMs ?? 1000;
  let everConnected = false;
  let refreshed401 = false;
  let refreshedSession = false;

  const trigger = () => {
    if (!stopped) void deps.run().catch(() => undefined);
  };

  const off = deps.store.onExternalActivity((path) => {
    const root = deps.root();
    if (!root) return;
    const rel = relative(resolve(root), resolve(path));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      trigger();
    }, deps.watcherMs ?? 2000);
  });

  const startPoll = () => {
    if (poll) return;
    poll = setInterval(trigger, deps.pollMs ?? 5 * 60 * 1000);
  };
  const stopPoll = () => {
    if (poll) clearInterval(poll);
    poll = null;
  };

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
        stopPoll();
        if (everConnected) trigger();
        everConnected = true;
      });
      ws.on("message", (data) => {
        try {
          const event = JSON.parse(String(data)) as { event?: string; vault?: string; seq?: number; inviteId?: string };
          if (event.event === "invite.created" && typeof event.inviteId === "string") {
            deps.onInvite?.(event.inviteId);
          } else if (event.event === "vault.members" && event.vault === deps.vaultId()) {
            deps.onMembers?.(event.vault!);
          } else if (event.event === "vault.updated" && event.vault === deps.vaultId()) {
            void (async () => {
              const applied = deps.appliedSeq ? await deps.appliedSeq().catch(() => 0) : 0;
              if (typeof event.seq !== "number" || event.seq > applied) trigger();
            })();
          }
        } catch {
          // Ignore non-JSON frames.
        }
      });
      ws.on("close", (code) => {
        socket = null;
        if (code === 4403) deps.onForbiddenClose?.();
        startPoll();
        schedule();
      });
      ws.on("error", () => deps.log("sync_triggers_socket_error"));
      ws.on("unexpected-response", (_req, res) => {
        deps.log(`sync_triggers_rejected_${res.statusCode ?? 0}`);
        socket = null;
        if (res.statusCode === 403) {
          let raw = "";
          res.on("data", (chunk) => { raw += String(chunk); });
          res.on("end", () => {
            let code = "";
            try { code = String((JSON.parse(raw) as { error?: unknown }).error ?? ""); } catch { code = ""; }
            if (code === "device_session_required" && !refreshedSession) {
              refreshedSession = true;
              void deps.getDeviceSession(true).then(() => schedule(), () => {
                deps.log("sync_triggers_signed_out");
                deps.onAuthError?.("signed_out");
                stopPoll();
              });
              return;
            }
            if (code === "device_session_required") {
              deps.log("sync_triggers_device_removed");
              deps.onAuthError?.("device_removed");
              stopPoll();
              return;
            }
            if (code === "unknown_account") {
              deps.log("sync_triggers_signed_out");
              deps.onAuthError?.("signed_out");
              stopPoll();
              return;
            }
            deps.log("sync_triggers_refused");
            deps.onAuthError?.("not_allowlisted");
            stopPoll();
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
              stopPoll();
            }
          });
          return;
        }
        if (res.statusCode === 401) {
          deps.log("sync_triggers_signed_out");
          deps.onAuthError?.("signed_out");
          stopPoll();
          return;
        }
        startPoll();
        schedule();
      });
    } catch {
      deps.log("sync_triggers_unavailable");
      startPoll();
      schedule();
    }
  };

  void connect();
  return {
    stop() {
      stopped = true;
      off();
      if (debounce) clearTimeout(debounce);
      if (retry) clearTimeout(retry);
      stopPoll();
      socket?.close();
      socket = null;
    },
  };
}
