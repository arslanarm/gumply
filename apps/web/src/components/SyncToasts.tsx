/** U4: came-back toast stack; app-level so a collapsed sidebar cannot hide it. */
import { useEffect, useState } from "react";
import { syncBridge, type SyncEvent } from "../lib/sync-bridge.js";
import { useT } from "../i18n/index.js";
import { pageHash } from "../lib/routing.js";

interface Toast { key: string; path: string; device: string }

export function SyncToasts() {
  const t = useT();
  const [toasts, setToasts] = useState<Toast[]>([]);
  useEffect(() => {
    const bridge = syncBridge();
    if (!bridge) return;
    return bridge.onState((next: SyncEvent) => {
      if (next.kind !== "vault" || !next.notes?.length) return;
      setToasts((current) => {
        const keys = new Set(current.map((note) => note.key));
        const fresh = next.notes!.map((note) => ({ key: note.key ?? `${note.fileId}-${note.device}`, path: note.path, device: note.device })).filter((note) => !keys.has(note.key));
        return [...current, ...fresh];
      });
    });
  }, []);
  if (!toasts.length) return null;
  return (
    <div className="sync-toasts" data-testid="sync-toasts">
      {toasts.map((note) => (
        <div key={note.key} data-testid="sync-toast">
          <span>{t("settings.sync.notes.cameBack", { path: note.path, device: note.device })}</span>
          {note.path.endsWith(".md") ? (
            <button type="button" onClick={() => { window.location.hash = pageHash(note.path.replace(/\.md$/, "")); setToasts((current) => current.filter((item) => item.key !== note.key)); }}>
              {t("settings.sync.notes.open")}
            </button>
          ) : null}
          <button type="button" onClick={() => setToasts((current) => current.filter((item) => item.key !== note.key))}>{t("common.close")}</button>
        </div>
      ))}
    </div>
  );
}
