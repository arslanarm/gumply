/**
 * Browser build only (plan/web-app §3): the 7-day export reminder for a vault
 * that is not synced. The export action is a stub until B5 lands; dismissing it
 * hides it for this browser vault.
 */
import { useState } from "react";
import { useT } from "../i18n/index.js";
import { apiTransportFetch } from "../api/worker-transport.js";
import { exportVault } from "../lib/export-vault.js";
import { firstSeenAt } from "../lib/browser-start.js";
import {
  dismissExportReminder,
  exportReminderDismissedAt,
  isVaultSynced,
  lastExportAt,
  shouldShowExportReminder,
} from "../lib/export-reminder.js";

// `now` is computed at render; a tab left open past day 7 shows the reminder on
// the next render (an acceptable case for a once-a-week notice).
export function BrowserNotices({ now = Date.now() }: { now?: number }) {
  const t = useT();
  const [dismissedAt, setDismissedAt] = useState<number | null>(() => exportReminderDismissedAt());
  const [lastExport, setLastExport] = useState<number | null>(() => lastExportAt());
  const [exportFailed, setExportFailed] = useState(false);
  const [exportWarning, setExportWarning] = useState(false);
  const show = shouldShowExportReminder({
    now,
    firstSeen: firstSeenAt(),
    lastExport,
    dismissedAt,
    synced: isVaultSynced(),
  });
  if (!show) return null;
  return (
    <div className="browser-export-reminder" role="status" data-testid="export-reminder">
      <span data-testid="export-reminder-text">
        {lastExport === null ? t("browser.reminderNever") : t("browser.reminderSince", { when: new Date(lastExport).toLocaleDateString() })}
      </span>
      <button
        type="button"
        className="button-secondary"
        data-testid="export-reminder-export"
        onClick={() => {
          void exportVault({
            includeHistory: false,
            fetchImpl: apiTransportFetch,
            onWarning: (code) => {
              if (code === "no-stream") setExportWarning(true);
            },
          })
            .then((result) => {
              if (result === "exported") setLastExport(Date.now());
              else setExportFailed(false);
            })
            .catch((error) => {
              console.error("[gumply] export failed:", error);
              setExportFailed(true);
            });
        }}
      >
        {t("browser.reminderExport")}
      </button>
      {exportWarning ? (
        <span className="settings-hint" data-testid="export-reminder-warning">
          {t("browser.exportNoStreamWarning")}
        </span>
      ) : null}
      {exportFailed ? (
        <span className="settings-hint" data-testid="export-reminder-error">
          {t("browser.exportFailed")}
        </span>
      ) : null}
      <button
        type="button"
        className="icon-button"
        aria-label={t("browser.reminderDismiss")}
        data-testid="export-reminder-dismiss"
        onClick={() => {
          dismissExportReminder();
          setDismissedAt(Date.now());
        }}
      >
        ×
      </button>
    </div>
  );
}
