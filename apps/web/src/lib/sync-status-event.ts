/** Pure status reducer so browser-only clearing never wipes desktop state. */
import { FOLDER_REPLACED, SHARED_NOT_CONNECTED, type VaultStatus } from "./sync-status-flow.js";

export interface SyncStatusView {
  status: VaultStatus | null;
  browserVaultId: string | null;
  /** The account's phase, so a linked vault can say "Sign in again". */
  phase?: string;
}

type Account = { phase?: string; vaultId?: string; state?: VaultStatus["state"]; error?: string; sharedNotConnected?: boolean };

/** The one error a snapshot has to name; the others come with the first round's event. */
const replaced = (from: { error?: string }) => (from.error === FOLDER_REPLACED ? { error: FOLDER_REPLACED } : {});

export function applySyncStatusEvent(view: SyncStatusView, browser: boolean, event: unknown): SyncStatusView {
  const next = event as { kind?: string; phase?: string; vaultId?: string; state?: VaultStatus["state"] };
  if (next?.kind === "vault") {
    return { ...view, status: next as VaultStatus, browserVaultId: browser ? (next.vaultId ?? null) : view.browserVaultId };
  }
  // Link events share the channel and have their own phases.
  const phase = next?.kind === undefined && next?.phase ? { phase: next.phase } : {};
  if (!browser) return { ...view, ...phase };
  // Browser account phases carry the binding only while it exists; clearing is
  // browser-only (desktop's account/link phases must keep the vault state).
  const vaultId = next?.vaultId ?? null;
  return {
    ...view,
    ...phase,
    status: vaultId ? { state: next.state ?? "idle" } : null,
    browserVaultId: vaultId,
  };
}

/**
 * Startup: `sync.state` (account) — only browser resets status without a binding. On the desktop
 * it fills in what `sync.brake.review` can't know before the sync host runs (sign-in needed).
 */
export function applyAccountSnapshot(
  view: SyncStatusView,
  browser: boolean,
  account: Account | null | undefined,
): SyncStatusView {
  const vaultId = account?.vaultId ?? null;
  const phase = account?.phase ? { phase: account.phase } : {};
  if (!browser) {
    const status: VaultStatus | null = account?.sharedNotConnected
      ? { state: "error", error: SHARED_NOT_CONNECTED }
      : vaultId ? { state: account?.state ?? "pending", ...replaced(account!) } : null;
    return { ...view, ...phase, status: view.status?.state ? view.status : status };
  }
  return { ...phase, status: vaultId ? { state: account?.state ?? "idle" } : null, browserVaultId: vaultId };
}

/** Startup: `sync.brake.review` (the initial vault status on desktop and browser). */
export function applyBrakeSnapshot(
  view: SyncStatusView,
  brake: { state?: VaultStatus["state"]; error?: string; lastSyncedAt?: string } | null | undefined,
): SyncStatusView {
  if (!brake?.state) return view;
  return {
    ...view,
    status: { state: brake.state, ...replaced(brake), ...(brake.lastSyncedAt ? { lastSyncedAt: brake.lastSyncedAt } : {}) },
  };
}
