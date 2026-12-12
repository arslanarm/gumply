/** W2: the watcher, the vault.updated socket and the fallback poll. No UI. */
import { isAbsolute, relative, resolve } from "node:path";
import { startDeviceSocket, type DesktopDeviceSocket } from "./device-socket.js";

export interface SyncTriggerDeps {
  root: () => string | null;
  vaultId: () => string | undefined;
  appliedSeq?: () => Promise<number>;
  onAuthError?: (error: "signed_out" | "not_allowlisted" | "device_removed") => void;
  /** A 4403 close: a removed member/device; the host may react. */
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
  /** #pqr5yrq9: see `DeviceSocketDeps.onNetworkLost`. */
  onNetworkLost?: () => void;
}

/**
 * The device socket is created here and shared with the live-session relay
 * (`plan/sync-live` L-W1): one `/api/ws` per device.
 */
export function startSyncTriggers(deps: SyncTriggerDeps): { stop(): void; socket: DesktopDeviceSocket } {
  let stopped = false;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;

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

  const onText = (text: string) => {
    try {
      const event = JSON.parse(text) as { event?: string; vault?: string; seq?: number; inviteId?: string };
      if (event.event === "invite.created" && typeof event.inviteId === "string") {
        deps.onInvite?.(event.inviteId);
      } else if (event.event === "vault.members" && typeof event.vault === "string" && event.vault === deps.vaultId()) {
        deps.onMembers?.(event.vault);
      } else if (event.event === "vault.updated" && event.vault === deps.vaultId()) {
        void (async () => {
          const applied = deps.appliedSeq ? await deps.appliedSeq().catch(() => 0) : 0;
          if (typeof event.seq !== "number" || event.seq > applied) trigger();
        })();
      }
    } catch {
      // Ignore non-JSON frames; binary live frames go to `socket.onBinary`.
    }
  };

  const socket = startDeviceSocket({
    baseUrl: deps.baseUrl,
    getAccessToken: deps.getAccessToken,
    getDeviceSession: deps.getDeviceSession,
    onAuthError: deps.onAuthError,
    onText,
    log: deps.log,
    retryMs: deps.retryMs,
    maxRetryMs: deps.maxRetryMs,
    ...(deps.onNetworkLost ? { onNetworkLost: deps.onNetworkLost } : {}),
  });
  socket.onOpen(() => {
    stopPoll();
    // Every open, the first included, starts a round: a local edit made after the
    // vault's first round scanned, or a vault.updated sent before the socket was up,
    // would otherwise wait for an unrelated trigger.
    trigger();
  });
  socket.onDown(startPoll);
  socket.onStop(stopPoll);
  socket.onClose((code) => {
    if (code === 4403) deps.onForbiddenClose?.();
  });

  return {
    socket,
    stop() {
      stopped = true;
      off();
      if (debounce) clearTimeout(debounce);
      stopPoll();
      socket.stop();
    },
  };
}
