/** The open vault's sync state, for Vault settings (and the browser's Sync dialog). */
import { useEffect, useState } from "react";
import { syncBridge, syncCommand, type HeldBack, type SyncState, type SyncVaultState } from "./sync-bridge.js";
import { FOLDER_REPLACED, SHARED_NOT_CONNECTED } from "./sync-status-flow.js";

export interface OpenVault {
  vault: SyncVaultState | null;
  /** The synced vault this folder is linked to; none while it is only on this computer. */
  boundVaultId: string | undefined;
  noAccess: boolean;
  /** #v6nns3e8: what stays only here from the time this person could only read the vault. */
  heldBack: HeldBack | null;
  /** #tcue7arx: the open vault is a newly accepted shared one that isn't linked yet. */
  openingShared: boolean;
  /** The open folder was made for a shared vault, but is no longer the one that was recorded. */
  notConnected: boolean;
  /** The vault whose link preview is open ("Link again"). */
  focusVaultId: string | null;
  busy: boolean;
  linkAgain: () => void;
  resumeShared: () => Promise<void>;
  /** #4agaezh5: a shared vault whose folder can't be written to goes to a new folder in another place. */
  chooseSharedFolder: () => Promise<void>;
  resume: () => Promise<void>;
  turnOff: () => Promise<void>;
}

export function useOpenVault(state: SyncState): OpenVault {
  const [vault, setVault] = useState<SyncVaultState | null>(null);
  // Kept when an event between two rounds says nothing about it.
  const [heldBack, setHeldBack] = useState<HeldBack | null>(null);
  const [focusVaultId, setFocusVaultId] = useState<string | null>(null);
  const [openingShared, setOpeningShared] = useState(false);
  const [notConnected, setNotConnected] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // The current binding may already be removed/read-only before the dialog
    // opens; sync.state carries it, then live vault events keep it fresh.
    void syncCommand<{ vaultId?: unknown; state?: unknown; role?: unknown; error?: unknown; notSynced?: unknown; heldBack?: HeldBack; openingShared?: unknown; sharedNotConnected?: unknown }>("sync.state").then((current) => {
      setOpeningShared(current?.openingShared === true);
      setNotConnected(current?.sharedNotConnected === true);
      if (!current || typeof current.vaultId !== "string" || typeof current.state !== "string") return;
      setHeldBack(current.heldBack ?? null);
      setVault({
        kind: "vault",
        vaultId: current.vaultId,
        state: current.state as SyncVaultState["state"],
        ...(current.error === FOLDER_REPLACED ? { error: FOLDER_REPLACED } : {}),
        ...(current.role === "owner" || current.role === "edit" || current.role === "read" ? { role: current.role } : {}),
        ...(Array.isArray(current.notSynced) ? { notSynced: current.notSynced.filter((path): path is string => typeof path === "string") } : {}),
      });
    }, () => undefined);
    // sync.state has no time of the last round; the host's own state does.
    void syncCommand<{ vaultId?: unknown; state?: unknown; lastSyncedAt?: unknown } | null>("sync.brake.review").then((current) => {
      if (typeof current?.lastSyncedAt !== "string") return;
      const lastSyncedAt = current.lastSyncedAt;
      setVault((known) => (known && !known.lastSyncedAt ? { ...known, lastSyncedAt } : known));
    }, () => undefined);
    const bridge = syncBridge();
    if (!bridge) return;
    return bridge.onState((next) => {
      if (next && typeof next === "object" && (next as { kind?: string }).kind === "vault") {
        const event = next as SyncVaultState;
        if (event.error === SHARED_NOT_CONNECTED) {
          setNotConnected(true);
          setOpeningShared(false);
          setVault(null);
          return;
        }
        setVault(event);
        if (event.state === "idle") {
          setHeldBack(event.heldBack ?? null);
          setOpeningShared(false);
          setNotConnected(false);
          // Linked again: back from the preview to the linked view.
          setFocusVaultId((focused) => (focused === event.vaultId ? null : focused));
        }
      }
    });
  }, []);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } catch {
      // The vault's own event says what is wrong and keeps the button.
    } finally {
      setBusy(false);
    }
  };

  return {
    vault,
    boundVaultId: vault?.state === "off" ? undefined : vault?.vaultId ?? state.vaultId,
    noAccess: vault?.state === "removed" || vault?.state === "left",
    heldBack: vault && vault.state !== "off" && vault.role !== "read" ? heldBack : null,
    openingShared,
    notConnected,
    focusVaultId,
    busy,
    linkAgain: () => { if (vault?.vaultId) setFocusVaultId(vault.vaultId); },
    resumeShared: () => run(async () => {
      await syncCommand("sync.shared.resume");
      setOpeningShared(false);
    }),
    chooseSharedFolder: () => run(async () => {
      const vaultId = vault?.vaultId;
      if (!vaultId) return;
      // The folder picker (#fkzkfwyi); cancelled, nothing changes.
      const place = await syncCommand<{ picked?: boolean } | null>("sync.vault.choosePlace", { vaultId });
      if (place?.picked !== true) return;
      // A new folder there, linked and opened; the one that can't be written to is left as it is.
      await syncCommand("sync.vault.download", { vaultId });
    }),
    resume: () => run(() => syncCommand("sync.resume")),
    turnOff: async () => {
      await syncCommand("sync.vault.turnOff").catch(() => undefined);
      setVault(null);
    },
  };
}
