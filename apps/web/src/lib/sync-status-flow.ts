/** U4/U5/U7: status labels, too-large line, recent came-back notes. */
/** The `error` of a folder that was made for a shared vault but could not be connected to it. */
export const SHARED_NOT_CONNECTED = "shared_not_connected";

/** The `error` of a synced vault whose folder was replaced by another one at the same path (#abdpia7m). */
export const FOLDER_REPLACED = "folder_replaced";

export interface VaultStatus { /** The account's phase: a linked vault can't sync while it is signed out. */ phase?: string; state?: string; error?: string; lastSyncedAt?: string; tooLarge?: string[]; notes?: Array<{ kind: string; fileId: string; path: string; device: string }> }

const signInNeeded = (status: VaultStatus | null) =>
  status?.phase === "renew" || status?.phase === "signed-out" || (status?.state === "error" && status.error === "signed_out");

/**
 * The open vault's status in words. `accountShown`: the account's own mark is on screen (the avatar),
 * so an account problem is only "Not syncing" here and the fix is offered once, there.
 */
export function statusLabel(
  status: VaultStatus | null,
  t: (key: any, args?: Record<string, string | number>) => string,
  { accountShown = false, locale }: { accountShown?: boolean; locale?: string } = {},
): string {
  const state = status?.state;
  if (!state || state === "off") return t("settings.sync.status.off");
  if (state === "removed" || state === "left") return t("settings.sync.status.noAccess");
  if (accountShown && (signInNeeded(status) || (state === "error" && status?.error === "device_removed"))) return t("settings.sync.status.notSyncing");
  if (state === "error" && status?.error === "device_removed") return t("settings.sync.status.deviceRemoved");
  if (state === "error" && status?.error === SHARED_NOT_CONNECTED) return t("settings.sync.status.notConnected");
  if (state === "error" && status?.error === FOLDER_REPLACED) return t("settings.sync.status.folderReplaced");
  if (signInNeeded(status)) return t("settings.sync.status.signInAgain");
  if (state === "syncing" || state === "pending") return t("settings.sync.status.syncing");
  if (state === "offline") return t("settings.sync.status.offline");
  if (state === "paused") return t("settings.sync.status.paused");
  if (state === "brake" || state === "error") return t("settings.sync.status.attention");
  return status?.lastSyncedAt ? t("settings.sync.status.syncedAt", { time: new Date(status.lastSyncedAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) }) : t("settings.sync.status.synced");
}

export type StatusTone = "ok" | "working" | "attention" | "off";

/** The dot beside the status. */
export function statusTone(status: VaultStatus | null): StatusTone {
  const state = status?.state;
  if (!state || state === "off") return "off";
  if (signInNeeded(status)) return "attention";
  if (state === "syncing" || state === "pending") return "working";
  return state === "idle" ? "ok" : "attention";
}

export type AccountMark = "signed-out" | "sign-in-again" | "device-removed" | "finish-setup" | "invites" | null;

/** What the avatar says about the account; the most urgent thing first. */
export function accountMark(account: { phase: string; reason?: string }, { deviceRemoved = false, invites = 0 } = {}): AccountMark {
  if (account.phase === "signed-out") return account.reason ? "sign-in-again" : "signed-out";
  if (account.phase === "renew") return "sign-in-again";
  if (deviceRemoved) return "device-removed";
  if (account.phase === "needs-setup" || account.phase === "needs-recovery" || account.phase === "awaiting-recovery-confirm") return "finish-setup";
  return account.phase === "ready" && invites > 0 ? "invites" : null;
}

/** Whether a sync event says this device was removed from the account, isn't any more, or neither. */
export function deviceRemovedAfter(event: { kind?: string; phase?: string; state?: string; error?: string }, before: boolean): boolean {
  if (event.kind === undefined) return event.phase === "signed-out" ? false : before;
  if (event.kind !== "vault") return before;
  if (event.state === "error" && event.error === "device_removed") return true;
  return event.state === "idle" ? false : before;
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
