/** Pure status reducer so browser-only clearing never wipes desktop state. */
import type { VaultStatus } from "./sync-status-flow.js";

export interface SyncStatusView {
  status: VaultStatus | null;
  browserVaultId: string | null;
}

export function applySyncStatusEvent(view: SyncStatusView, browser: boolean, event: unknown): SyncStatusView {
  const next = event as { kind?: string; vaultId?: string; state?: VaultStatus["state"] };
  if (next?.kind === "vault") {
    return { status: next as VaultStatus, browserVaultId: browser ? (next.vaultId ?? null) : view.browserVaultId };
  }
  if (!browser) return view;
  // Browser account phases carry the binding only while it exists; clearing is
  // browser-only (desktop's account/link phases must keep the vault state).
  const vaultId = next?.vaultId ?? null;
  return {
    status: vaultId ? { state: next.state ?? "idle" } : null,
    browserVaultId: vaultId,
  };
}

/** Startup: `sync.state` (account) — only browser resets status without a binding. */
export function applyAccountSnapshot(
  view: SyncStatusView,
  browser: boolean,
  account: { vaultId?: string; state?: VaultStatus["state"] } | null | undefined,
): SyncStatusView {
  const vaultId = account?.vaultId ?? null;
  if (!browser) return view;
  return { status: vaultId ? { state: account?.state ?? "idle" } : null, browserVaultId: vaultId };
}

/** Startup: `sync.brake.review` (the initial vault status on desktop and browser). */
export function applyBrakeSnapshot(
  view: SyncStatusView,
  brake: { state?: VaultStatus["state"]; lastSyncedAt?: string } | null | undefined,
): SyncStatusView {
  return {
    ...view,
    status: { state: brake?.state, ...(brake?.lastSyncedAt ? { lastSyncedAt: brake.lastSyncedAt } : {}) },
  };
}
