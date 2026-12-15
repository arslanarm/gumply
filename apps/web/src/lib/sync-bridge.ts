/**
 * The dev-only sync bridge (C3/C5): `window.gumplySync` is injected by a
 * contextBridge preload only when sync dev mode is on. The renderer gets
 * public state and a fixed command allowlist; never keys or tokens.
 */
export type SyncPhase = "signed-out" | "unreachable" | "renew" | "needs-setup" | "awaiting-recovery-confirm" | "ready" | "needs-recovery";
export type LinkPhase = "starting" | "waiting" | "commit" | "code" | "payload" | "linked" | "failed";

export interface HeldBack {
  owner: string | null;
  files: Array<{ path: string; action: "upload" | "move" | "delete"; ask: boolean }>;
}

export interface SyncVaultState {
  kind: "vault";
  bindingId?: string;
  vaultId?: string;
  state: "off" | "pending" | "syncing" | "idle" | "paused" | "brake" | "offline" | "error" | "removed" | "left";
  lastSyncedAt?: string;
  error?: string;
  /** #4agaezh5: with `folder_not_writable`, the folder the system didn't let Gumply write to. */
  folder?: string;
  progress?: { done: number; total: number };
  notes?: Array<{ kind: string; key?: string; fileId: string; path: string; device: string }>;
  tooLarge?: string[];
  conflictCopies?: string[];
  backups?: string[];
  brake?: Array<{ fileId: string; path: string; action: string; device: string }>;
  /** H2: local paths a read-only member could not upload. */
  notSynced?: string[];
  /** #v6nns3e8: what stayed here while the person could only read. Present when a round ends, if there is any. */
  heldBack?: HeldBack;
  /** H2: the vault's role, for the read-only badge. */
  role?: "owner" | "edit" | "read";
  /** The vault's name when a round is over, null when it has none. Without the field nothing changed. */
  vaultName?: string | null;
}

export type SyncEvent = SyncState | SyncVaultState;

export interface SyncState {
  /** Link states share the channel but carry `kind: "link"`. */
  kind?: "link";
  phase: SyncPhase | LinkPhase;
  accountId?: string;
  /** The account's own email, once the desktop has seen it in a vault's member list. */
  email?: string;
  /** The open vault's binding, when there is one (U8 sharing). */
  vaultId?: string;
  /** The open synced vault's name, also offline; none until it has one. Vault events carry a new one. */
  vaultName?: string;
  /** The open vault is an accepted shared vault that isn't linked yet (#tcue7arx). */
  openingShared?: boolean;
  /** The open folder was made for a shared vault but was replaced, so it isn't connected to it. */
  sharedNotConnected?: boolean;
  /** The vault's error code, when the folder at its path is another one (#abdpia7m). */
  error?: string;
  deviceId?: string;
  deviceName?: string;
  /** Why the session was ended (a code, never a token). */
  reason?: string;
  /** Six display digits or a link failure code; never secrets. */
  code?: string;
  failure?: string;
  /** When the new device's link request arrived (ISO). */
  requestedAt?: string;
}

export interface SyncRecovery {
  words: string[];
  confirmIndices: number[];
}

export interface SyncDevice {
  id: string;
  name: string;
  current: boolean;
  createdAt: string;
}

export interface SyncMemberCode {
  words: string[];
  qr: string;
}

export interface SyncInvite {
  id: string;
  vaultId: string;
  role: "edit" | "read";
  inviterEmail: string | null;
  code: SyncMemberCode;
}

export interface SyncMember {
  accountId: string;
  role: "owner" | "edit" | "read";
  state: "pending" | "active";
  email?: string | null;
  inviteId?: string | null;
}

export interface SyncSetupResult {
  state: SyncState;
  recovery?: SyncRecovery;
}

interface BridgeResponse {
  ok?: boolean;
  result?: unknown;
  error?: string;
  /** The server refused the operation for good (a 4xx live join, not an offline/startup failure). */
  refused?: boolean;
  vaultId?: string;
}

export interface SyncBridge {
  onState(callback: (state: SyncEvent) => void): () => void;
  command(name: string, args?: unknown): Promise<BridgeResponse>;
}

declare global {
  interface Window {
    gumplySync?: SyncBridge;
  }
}

export function syncBridge(): SyncBridge | null {
  return typeof window === "undefined" ? null : (window.gumplySync ?? null);
}

export async function syncCommand<T>(name: string, args?: unknown): Promise<T> {
  const bridge = syncBridge();
  if (!bridge) throw new Error("sync_bridge_unavailable");
  const response = await bridge.command(name, args);
  if (!response.ok) throw Object.assign(new Error(response.error ?? "sync_command_failed"), { code: response.error, ...(response.refused === true ? { refused: true } : {}), ...(response.vaultId ? { vaultId: response.vaultId } : {}) });
  return response.result as T;
}

/** Only an account/phase event may replace the dialog's SyncState; not vault,
 * link or invite toasts (those share the same channel). */
export function isAccountSyncState(next: unknown): next is SyncState {
  return !!next && typeof next === "object" && typeof (next as { kind?: unknown }).kind === "undefined";
}
