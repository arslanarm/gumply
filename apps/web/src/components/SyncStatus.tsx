/** U7: the sync status in the sidebar footer. */
import { useEffect, useRef, useState } from "react";
import { isAccountSyncState, syncBridge, syncCommand, type SyncEvent } from "../lib/sync-bridge.js";
import { statusLabel, type VaultStatus } from "../lib/sync-status-flow.js";
import { applyAccountSnapshot, applyBrakeSnapshot, applySyncStatusEvent, type SyncStatusView } from "../lib/sync-status-event.js";
import { useT } from "../i18n/index.js";
import { workerTransportEnabled } from "../api/worker-transport.js";

export function SyncStatus({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [available, setAvailable] = useState(false);
  /** Browser: the bound vault (absent for a local-only or turned-off vault). */
  const [browserVaultId, setBrowserVaultId] = useState<string | null>(null);
  const [phase, setPhase] = useState<string | undefined>(undefined);
  const view = useRef<SyncStatusView>({ status: null, browserVaultId: null });
  const apply = (next: unknown) => {
    view.current = applySyncStatusEvent(view.current, workerTransportEnabled(), next);
    setStatus(view.current.status);
    setBrowserVaultId(view.current.browserVaultId);
    setPhase(view.current.phase);
  };

  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    const readAccount = () => {
      void syncCommand<{ phase?: string; accountId?: string; vaultId?: string; state?: VaultStatus["state"]; sharedNotConnected?: boolean }>("sync.state").then((account) => {
        if (account?.phase === "signed-out" || !account?.accountId) return;
        setAvailable(true);
        view.current = applyAccountSnapshot(view.current, workerTransportEnabled(), account);
        setBrowserVaultId(view.current.browserVaultId);
        setStatus(view.current.status);
        setPhase(view.current.phase);
      }, () => undefined);
    };
    readAccount();
    void syncCommand<{ state?: string; vaultId?: string; lastSyncedAt?: string }>("sync.brake.review").then(
      (current) => {
        // Keep the desktop's initial paused/error state in the ref too: the
        // first account/link phase event must not reset it.
        view.current = applyBrakeSnapshot(view.current, current as { state?: VaultStatus["state"]; lastSyncedAt?: string });
        setStatus(view.current.status);
      },
      () => undefined,
    );
    return bridge.onState((next: SyncEvent) => {
      // Adding a device reports on this channel too; that says nothing about the account.
      if (isAccountSyncState(next) && "phase" in next) {
        setAvailable(next.phase !== "signed-out" && Boolean(next.accountId));
      }
      apply(next);
      // A device that has just been added gets its account now, with no account event.
      if (next.kind === "link" && next.phase === "linked") readAccount();
    });
  }, []);

  if (!available) return null;
  const browser = workerTransportEnabled();
  if (browser && !browserVaultId) return null;
  const label =
    browser && status?.state === "idle" && phase !== "renew"
      ? t("settings.sync.status.syncedWhileOpen")
      : statusLabel(status && { ...status, phase }, t);
  return (
    <button type="button" className="sync-status" data-testid="sync-status" onClick={onOpen}>
      {label}
    </button>
  );
}
