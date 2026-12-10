import type { HistoryItem } from "../api/client.js";
import type { t as translate } from "../i18n/index.js";

/**
 * A History row's "who" label (spec/version-history §6.2).
 *
 * #9cdwggcy: a synced version names the device that made it, as the sync engine stored it in
 * `client` (A1's `formatDevice`: "<device> (<person>)" for someone else's device, the plain
 * device name for one's own). A synced row without a `client` (older versions) keeps the plain
 * sync label; the version kept from before a sync says so. This device's own saves stay "You".
 */
export function historySourceLabel(item: Pick<HistoryItem, "source" | "reason" | "client">, t: typeof translate): string {
  if (item.source === "mcp") return item.client ? t("history.source.mcp", { client: item.client }) : t("history.source.mcpUnnamed");
  if (item.source === "sync") {
    if (item.reason === "before-sync") return t("history.source.beforeSync");
    // #8f59xcxa: a live session's version names the devices it was edited with.
    if (item.reason === "live" && item.client) return t("history.source.liveWith", { client: item.client });
    if (item.client) return t(item.reason === "merge" ? "history.source.syncMerge" : "history.source.syncFrom", { client: item.client });
    return t("history.source.sync");
  }
  return t(`history.source.${item.source}` as const);
}

/**
 * The note a reason adds under the row, or null when the reason needs none (an edit, or a sync
 * reason the source label already says). Renames, moves and restores have their own notes.
 */
export function historyReasonNote(reason: HistoryItem["reason"], t: typeof translate): string | null {
  if (reason === "session" || reason === "trash" || reason === "conflict") return t(`history.reason.${reason}` as const);
  if (reason === "before-reload") return t("history.reason.beforeReload");
  if (reason === "database") return t("history.reason.database");
  return null;
}
