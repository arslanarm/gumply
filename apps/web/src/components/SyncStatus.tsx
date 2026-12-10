/** U7: the sync status in the sidebar footer. */
import { useEffect, useRef, useState } from "react";
import { syncBridge, syncCommand, type SyncEvent } from "../lib/sync-bridge.js";
import { statusLabel, type VaultStatus } from "../lib/sync-status-flow.js";
import { applySyncStatusEvent } from "../lib/sync-status-event.js";
import { useT } from "../i18n/index.js";
import { workerTransportEnabled } from "../api/worker-transport.js";

export function SyncStatus({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [available, setAvailable] = useState(false);
  /** Browser: the bound vault (absent for a local-only or turned-off vault). */
  const [browserVaultId, setBrowserVaultId] = useState<string | null>(null);
  const view = useRef<{ status: VaultStatus | null; browserVaultId: string | null }>({ status: null, browserVaultId: null });
  const apply = (next: unknown) => {
    view.current = applySyncStatusEvent(view.current, workerTransportEnabled(), next);
    setStatus(view.current.status);
    setBrowserVaultId(view.current.browserVaultId);
  };

  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    void syncCommand<{ phase?: string; accountId?: string; vaultId?: string; state?: VaultStatus["state"] }>("sync.state").then((account) => {
      if (account?.phase === "signed-out" || !account?.accountId) return;
      setAvailable(true);
      setBrowserVaultId(account.vaultId ?? null);
      view.current = { status: account.vaultId ? { state: account.state ?? "idle" } : null, browserVaultId: account.vaultId ?? null };
      if (account.vaultId) setStatus({ state: account.state ?? "idle" });
    }, () => undefined);
    void syncCommand<{ state?: string; vaultId?: string; lastSyncedAt?: string }>("sync.brake.review").then(
      (current) => setStatus({ state: current?.state, ...(current?.lastSyncedAt ? { lastSyncedAt: current.lastSyncedAt } : {}) }),
      () => undefined,
    );
    return bridge.onState((next: SyncEvent) => {
      if (next.kind !== "vault" && "phase" in next) {
        setAvailable(next.phase !== "signed-out" && Boolean(next.accountId));
      }
      apply(next);
    });
  }, []);

  if (!available) return null;
  const browser = workerTransportEnabled();
  if (browser && !browserVaultId) return null;
  const label =
    browser && status?.state === "idle"
      ? t("settings.sync.status.syncedWhileOpen")
      : statusLabel(status, t);
  return (
    <button type="button" className="sync-status" data-testid="sync-status" onClick={onOpen}>
      {label}
    </button>
  );
}
