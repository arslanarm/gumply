/**
 * Browser build only (plan/web-app §3): the 7-day export reminder for a vault
 * that is not synced. The export action is a stub until B5 lands; dismissing it
 * hides it for this browser vault.
 */
import { useState } from "react";
import { useT } from "../i18n/index.js";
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
  const lastExport = lastExportAt();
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
      {/* B5 replaces this with the real export. */}
      <button type="button" className="button-secondary" data-testid="export-reminder-export" disabled>
        {t("browser.reminderExport")}
      </button>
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
