/** U7: the sync status in the sidebar footer. */
import { useEffect, useState } from "react";
import { syncBridge, syncCommand, type SyncEvent } from "../lib/sync-bridge.js";
import { statusLabel, type VaultStatus } from "../lib/sync-status-flow.js";
import { useT } from "../i18n/index.js";
import { workerTransportEnabled } from "../api/worker-transport.js";

export function SyncStatus({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    void syncCommand<{ phase?: string; accountId?: string }>("sync.state").then((account) => {
      if (account?.phase === "signed-out" || !account?.accountId) return;
      setAvailable(true);
    }, () => undefined);
    void syncCommand<{ state?: string; vaultId?: string; lastSyncedAt?: string }>("sync.brake.review").then(
      (current) => setStatus({ state: current?.state, ...(current?.lastSyncedAt ? { lastSyncedAt: current.lastSyncedAt } : {}) }),
      () => undefined,
    );
    return bridge.onState((next: SyncEvent) => {
      if (next.kind === "vault") {
        setStatus(next as VaultStatus);
        return;
      }
      if ("phase" in next) {
        setAvailable(next.phase !== "signed-out" && Boolean(next.accountId));
      }
    });
  }, []);

  if (!available) return null;
  const browser = workerTransportEnabled();
  const label =
    browser && (!status?.state || status.state === "idle")
      ? t("settings.sync.status.syncedWhileOpen")
      : statusLabel(status, t);
  return (
    <button type="button" className="sync-status" data-testid="sync-status" onClick={onOpen}>
      {label}
    </button>
  );
}
