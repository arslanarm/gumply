/** U4/U7: sidebar status and came-back toast, plus the recent-notes list. */
import { useEffect, useState } from "react";
import { syncBridge, syncCommand, type SyncEvent } from "../lib/sync-bridge.js";
import { mergeNotes, statusLabel, type StoredNote, type VaultStatus } from "../lib/sync-status-flow.js";
import { useT } from "../i18n/index.js";

const notesKey = (vaultId: string) => `gumply:sync-notes:${vaultId}`;

function readNotes(vaultId: string): StoredNote[] {
  try { return JSON.parse(localStorage.getItem(notesKey(vaultId)) ?? "[]") as StoredNote[]; } catch { return []; }
}

export function SyncStatus({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [toasts, setToasts] = useState<StoredNote[]>([]);

  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    void syncCommand<{ state?: string; vaultId?: string; lastSyncedAt?: string }>("sync.brake.review").then((current) => setStatus({ state: current?.state, ...(current?.lastSyncedAt ? { lastSyncedAt: current.lastSyncedAt } : {}) }), () => undefined);
    return bridge.onState((next: SyncEvent) => {
      if (next.kind !== "vault") return;
      setStatus(next as VaultStatus);
      if (next.notes?.length && next.vaultId) {
        const previous = readNotes(next.vaultId);
        const { fresh, all } = mergeNotes(previous, next.notes);
        localStorage.setItem(notesKey(next.vaultId), JSON.stringify(all));
        if (fresh.length) setToasts(fresh);
      }
    });
  }, []);

  return (
    <>
      <button type="button" className="sync-status" data-testid="sync-status" onClick={onOpen}>
        {statusLabel(status, t)}
      </button>
      {toasts.length ? (
        <div className="sync-toasts" data-testid="sync-toasts">
          {toasts.map((note) => (
            <div key={note.key} data-testid="sync-toast">
              <span>{t("settings.sync.notes.cameBack", { path: note.path, device: note.device })}</span>
              <button type="button" onClick={() => { window.location.hash = `#/${encodeURIComponent(note.path.replace(/\.md$/, ""))}`; setToasts((current) => current.filter((item) => item.key !== note.key)); }}>
                {t("settings.sync.notes.open")}
              </button>
              <button type="button" onClick={() => setToasts((current) => current.filter((item) => item.key !== note.key))}>{t("common.close")}</button>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}
