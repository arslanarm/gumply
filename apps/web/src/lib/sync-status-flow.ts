/** U4/U5/U7: status labels, too-large line, recent came-back notes. */
/** The `error` of a folder that was made for a shared vault but could not be connected to it. */
export const SHARED_NOT_CONNECTED = "shared_not_connected";

/** The `error` of a synced vault whose folder was replaced by another one at the same path (#abdpia7m). */
export const FOLDER_REPLACED = "folder_replaced";

export interface VaultStatus { /** The account's phase: a linked vault can't sync while it is signed out. */ phase?: string; state?: string; error?: string; lastSyncedAt?: string; tooLarge?: string[]; notes?: Array<{ kind: string; fileId: string; path: string; device: string }> }

export function statusLabel(status: VaultStatus | null, t: (key: any, args?: Record<string, string | number>) => string): string {
  const state = status?.state;
  if (!state || state === "off") return t("settings.sync.status.off");
  if (state === "removed" || state === "left") return t("settings.sync.status.noAccess");
  if (state === "error" && status?.error === "device_removed") return t("settings.sync.status.deviceRemoved");
  if (state === "error" && status?.error === SHARED_NOT_CONNECTED) return t("settings.sync.status.notConnected");
  if (state === "error" && status?.error === FOLDER_REPLACED) return t("settings.sync.status.folderReplaced");
  if (status?.phase === "renew" || status?.phase === "signed-out" || (state === "error" && status?.error === "signed_out")) return t("settings.sync.status.signInAgain");
  if (state === "syncing" || state === "pending") return t("settings.sync.status.syncing");
  if (state === "offline") return t("settings.sync.status.offline");
  if (state === "paused") return t("settings.sync.status.paused");
  if (state === "brake" || state === "error") return t("settings.sync.status.attention");
  return status?.lastSyncedAt ? t("settings.sync.status.syncedAt", { time: new Date(status.lastSyncedAt).toLocaleTimeString() }) : t("settings.sync.status.synced");
}

export function tooLargeLine(status: VaultStatus | null, t: (key: any, args?: Record<string, string | number>) => string): string | null {
  const count = status?.tooLarge?.length ?? 0;
  return count > 0 ? t("settings.sync.tooLarge.line", { count }) : null;
}

export interface StoredNote { key: string; path: string; device: string }

export function noteKey(note: { fileId: string; device: string }): string {
  return `${note.fileId}\u0000${note.device}`;
}

export function mergeNotes(previous: StoredNote[], notes: Array<{ fileId: string; path: string; device: string }>): { fresh: StoredNote[]; all: StoredNote[] } {
  const known = new Set(previous.map((note) => note.key));
  const fresh = notes.filter((note) => !known.has(noteKey(note))).map((note) => ({ key: noteKey(note), path: note.path, device: note.device }));
  return { fresh, all: [...fresh, ...previous].slice(0, 50) };
}

/** #57db9c2k: which actions the Sync dialog shows for a phase. */
export function syncDialogActions(phase: string): { setUp: boolean; unreachable: boolean; signOut: boolean } {
  return {
    setUp: phase === "needs-setup",
    unreachable: phase === "unreachable",
    // A stuck session can always be reset, except while recovery needs confirming.
    signOut: phase !== "signed-out" && phase !== "awaiting-recovery-confirm",
  };
}
