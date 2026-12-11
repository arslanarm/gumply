/** What in the open vault wants a look: pages in two versions, files too large to sync, recent sync notes. */
import { useEffect, useState } from "react";
import { api } from "../api/client.js";
import { isDesktopApp } from "../lib/desktop-app.js";
import { syncBridge, syncCommand } from "../lib/sync-bridge.js";
import { useT } from "../i18n/index.js";
import { tooLargeLine, type StoredNote } from "../lib/sync-status-flow.js";

export function SyncNeedsLook({ conflicts = 0, onConflicts }: { conflicts?: number; onConflicts?: () => void }) {
  const t = useT();
  const desktop = isDesktopApp();
  const [tooLarge, setTooLarge] = useState<string[]>([]);
  const [recent, setRecent] = useState<StoredNote[]>([]);
  const [showTooLarge, setShowTooLarge] = useState(false);
  const [showRecent, setShowRecent] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    const loadNotes = () => void syncCommand<StoredNote[]>("sync.notes.list").then((list) => setRecent(Array.isArray(list) ? list : []), () => undefined);
    loadNotes();
    void syncCommand<{ tooLarge?: string[] }>("sync.brake.review").then((current) => setTooLarge(current?.tooLarge ?? []), () => undefined);
    return syncBridge()?.onState((next) => {
      if (next.kind !== "vault") return;
      if ("tooLarge" in next) setTooLarge(next.tooLarge ?? []);
      if ("notes" in next) loadNotes();
    });
  }, []);

  /** U5b: show a too-large file in the file manager (the desktop only; the browser gets `revealed:false`). */
  const reveal = async (path: string) => {
    setError(false);
    try {
      await api.revealFile(path);
    } catch {
      setError(true);
    }
  };

  const copies = onConflicts ? conflicts : 0;
  if (!copies && !tooLarge.length && !recent.length) return null;
  return (
    <section className="mcp-section sync-rows" data-testid="sync-needs-look">
      <h3>{t("settings.sync.vaultSettings.needsLook")}</h3>
      {copies ? (
        <div className="sync-row" data-testid="sync-two-versions">
          <span>{t("settings.sync.vaultSettings.twoVersions", { count: copies })}</span>
          <button type="button" className="button-secondary" data-testid="sync-compare" onClick={onConflicts}>
            {t("settings.sync.vaultSettings.compare")}
          </button>
        </div>
      ) : null}
      {tooLarge.length ? (
        <div data-testid="sync-too-large">
          <div className="sync-row">
            <span>{tooLargeLine({ tooLarge }, t)}</span>
            <button type="button" className="button-secondary" aria-expanded={showTooLarge} onClick={() => setShowTooLarge((value) => !value)}>
              {t(showTooLarge ? "settings.sync.vaultSettings.hide" : "settings.sync.vaultSettings.show")}
            </button>
          </div>
          {showTooLarge ? (
            <ul className="sync-files" data-testid="sync-too-large-list">
              {tooLarge.map((path) => (
                <li key={path}>
                  <span>{path}</span>
                  {desktop ? (
                    <button type="button" className="button-secondary" data-testid="sync-too-large-reveal" onClick={() => void reveal(path)}>
                      {t("settings.sync.tooLarge.show")}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {error ? <p className="mcp-error" role="alert" data-testid="sync-vault-error">{t("settings.sync.error")}</p> : null}
        </div>
      ) : null}
      {recent.length ? (
        <details data-testid="sync-recent-notes" onToggle={(event) => setShowRecent(event.currentTarget.open)}>
          <summary className="sync-row">
            <span>{t("settings.sync.notes.recent")}</span>
            <span className="button-secondary">{t(showRecent ? "settings.sync.vaultSettings.hide" : "settings.sync.vaultSettings.show")}</span>
          </summary>
          <ul className="sync-files">{recent.map((note) => <li key={note.key}>{note.path} · {note.device}</li>)}</ul>
        </details>
      ) : null}
    </section>
  );
}
