/**
 * Browser build only (plan/web-app §3): a dismissible reminder after 7 days
 * without an export, for vaults that are not synced. The export action itself
 * arrives in B5; until then the reminder's button is a stub.
 *
 * Pure `shouldShowExportReminder` takes the clock and state, so the test can
 * inject "8 days later" without touching storage.
 */

export const REMINDER_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

const LAST_EXPORT_KEY = "gumply:last-export";
const DISMISSED_KEY = "gumply:export-reminder-dismissed";
const SYNCED_KEY = "gumply:browser-synced";

export interface ReminderState {
  /** Now, ms. */
  now: number;
  /** When this browser vault was first created, ms. */
  firstSeen: number | null;
  /** When the user last exported it, ms (null: never). */
  lastExport: number | null;
  /** When the reminder was last dismissed (null: never). A snooze: it returns after 7 days. */
  dismissedAt: number | null;
  /** Synced vaults never get the local-only export reminder. */
  synced: boolean;
}

/**
 * Show after 7 days since the last export (or since the vault was made).
 * Dismissal snoozes for another 7 days: this is the only data-loss reminder.
 */
export function shouldShowExportReminder(state: ReminderState): boolean {
  if (state.synced) return false;
  if (state.dismissedAt !== null && state.now - state.dismissedAt < REMINDER_AFTER_MS) return false;
  const since = state.lastExport ?? state.firstSeen;
  return since !== null && state.now - since >= REMINDER_AFTER_MS;
}

function store(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readTime(key: string): number | null {
  const value = Number(store()?.getItem(key) ?? "");
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function lastExportAt(): number | null {
  return readTime(LAST_EXPORT_KEY);
}

export function exportReminderDismissedAt(): number | null {
  return readTime(DISMISSED_KEY);
}

export function dismissExportReminder(now = Date.now()): void {
  store()?.setItem(DISMISSED_KEY, String(now));
}

/** B5 calls this after a successful export. */
export function recordExport(now = Date.now()): void {
  store()?.setItem(LAST_EXPORT_KEY, String(now));
  store()?.removeItem(DISMISSED_KEY);
}

/** B8 wires the real synced flag; for now a localStorage stub. */
export function isVaultSynced(): boolean {
  return store()?.getItem(SYNCED_KEY) === "1";
}

export function setVaultSynced(synced: boolean): void {
  if (synced) store()?.setItem(SYNCED_KEY, "1");
  else store()?.removeItem(SYNCED_KEY);
}
