/**
 * Browser build only (plan/web-app §3): the first-visit choice. Empty or demo,
 * then the browser's `storage.persist()` result is shown before entering.
 */
import { useState } from "react";
import { useT } from "../i18n/index.js";
import { chooseBrowserStart, persistMessageKey, type PersistResult } from "../lib/browser-start.js";

export function BrowserFirstRun({ onDone }: { onDone: () => void }) {
  const t = useT();
  const [result, setResult] = useState<PersistResult | null>(null);
  const [busy, setBusy] = useState(false);

  const start = async (mode: "empty" | "demo") => {
    setBusy(true);
    const persisted = await chooseBrowserStart(mode);
    setResult(persisted);
    setBusy(false);
  };

  return (
    <div className="browser-first-run" data-testid="browser-first-run">
      <div className="browser-first-run-card">
        <h1>{t("browser.firstRunTitle")}</h1>
        <p>{t("browser.firstRunBody")}</p>
        {result === null ? (
          <div className="browser-first-run-actions">
            <button type="button" className="button-primary" data-testid="browser-start-empty" disabled={busy} onClick={() => void start("empty")}>
              {t("browser.startEmpty")}
            </button>
            <button type="button" className="button-secondary" data-testid="browser-start-demo" disabled={busy} onClick={() => void start("demo")}>
              {t("browser.startDemo")}
            </button>
          </div>
        ) : (
          <div className="browser-first-run-result">
            <p data-testid="browser-persist-result">{t(persistMessageKey(result))}</p>
            <p className="browser-first-run-note">{t("browser.storageNote")}</p>
            <button type="button" className="button-primary" data-testid="browser-first-run-continue" onClick={onDone}>
              {t("browser.continue")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
