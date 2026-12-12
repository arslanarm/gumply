/** Public sync state shared by the main process and the dev-only bridge (no secrets). */
export type SyncPhase = "signed-out" | "unreachable" | "renew" | "needs-setup" | "awaiting-recovery-confirm" | "ready" | "needs-recovery";

export interface SyncState {
  phase: SyncPhase;
  accountId?: string;
  /** The account's own email, when a member list has shown it (`sync.state` only). */
  email?: string;
  deviceId?: string;
  deviceName?: string;
  /** Why the session was ended (a code, never a token). */
  reason?: string;
}

export interface SyncRecovery {
  words: string[];
  /** 1-based word positions to type back, in order. */
  confirmIndices: number[];
}

export interface SyncDeviceView {
  id: string;
  name: string;
  current: boolean;
  createdAt: string;
}

export interface SetupResult {
  state: SyncState;
  recovery?: SyncRecovery;
}

/** A sync operation's refusal, mapped to a command error. */
export class SyncRequestError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 502,
    readonly code: string,
  ) {
    super(code);
    this.name = "SyncRequestError";
  }
}

/** A per-vault sync state; shares the bridge channel with account/link state. */
export interface SyncVaultState {
  kind: "vault";
  bindingId?: string;
  vaultId: string;
  state: "off" | "pending" | "syncing" | "idle" | "paused" | "brake" | "offline" | "error" | "removed" | "left";
  lastSyncedAt?: string;
  error?: string;
  progress?: { done: number; total: number };
  notes?: Array<{ kind: string; key?: string; fileId: string; path: string; device: string }>;
  tooLarge?: string[];
  conflictCopies?: string[];
  backups?: string[];
  notSynced?: string[];
  heldBack?: { owner: string | null; files: Array<{ path: string; action: "upload" | "move" | "delete"; ask: boolean }> };
  brake?: Array<{ fileId: string; path: string; action: string; device: string }>;
}

export interface SyncLinkState {
  kind: "link";
  phase: "starting" | "waiting" | "commit" | "code" | "payload" | "linked" | "failed";
  code?: string;
  deviceName?: string;
  failure?: string;
}

import type { LiveBridgeEvent } from "@gumply/sync-engine/live/live-bridge";

export type SyncEvent = SyncState | SyncVaultState | SyncLinkState | LiveBridgeEvent;
