/** U1/U2: the pure turn-on/link flow behind SyncVaultSetup. */
export interface VaultDetection { tool: string; level: "block" | "warn" }
export interface VaultFact { vaultId: string; readable: boolean; name?: string; deviceName?: string; createdAt?: string; fileCount?: number }
/** Files that people in someone else's vault will see after linking (#fzp6zb3i). */
export interface VaultSharing { owner: string | null; files: string[] }
/** A reader's own files: they stay on this computer. */
export interface VaultReadOnly { files: string[] }
export interface VaultPreview { previewId: string; summary: string; files?: string[]; sharing?: VaultSharing; readOnly?: VaultReadOnly }

export function canChoose(detection: VaultDetection | "none" | null, notSynced: boolean): boolean {
  if (!detection) return false;
  if (detection === "none") return true;
  if (detection.level === "block") return false;
  return detection.level === "warn" ? notSynced : true;
}

type Translate = (key: any, args?: Record<string, string | number>) => string;

/** L2: a failed sync command's own message, never the generic one. */
export function isLinuxRuntime(): boolean {
  return typeof navigator !== "undefined" && /linux/i.test(`${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`);
}

export function syncErrorKey(code: string | undefined, options: { linux?: boolean } = {}): "settings.sync.storageUnavailable" | "settings.sync.storageUnavailableLinux" | "settings.sync.recovery.mismatch" | "settings.sync.recover.count" | "settings.sync.recover.invalid" | "settings.sync.recover.noKey" | "settings.sync.needsRecovery" | "settings.sync.needsSetup" | "settings.sync.error" {
  if (code === "storage_unavailable") return options.linux ? "settings.sync.storageUnavailableLinux" : "settings.sync.storageUnavailable";
  if (code === "recovery_mismatch") return "settings.sync.recovery.mismatch";
  if (code === "recovery_words_count") return "settings.sync.recover.count";
  if (code === "recovery_words_invalid") return "settings.sync.recover.invalid";
  if (code === "no_recovery_key") return "settings.sync.recover.noKey";
  if (code === "needs_recovery") return "settings.sync.needsRecovery";
  if (code === "needs_setup") return "settings.sync.needsSetup";
  return "settings.sync.error";
}

export function vaultRow(vault: VaultFact, t: Translate, locale?: string): string {
  if (vault.readable && vault.name) {
    return vault.fileCount === undefined ? vault.name : t("settings.sync.vault.rowNamed", { name: vault.name, files: vault.fileCount });
  }
  const device = vault.deviceName ?? t("settings.sync.vault.unknownDevice");
  const date = vault.createdAt ? new Date(vault.createdAt).toLocaleDateString(locale) : "";
  if (!vault.readable) return t("settings.sync.vault.unreadable");
  return vault.fileCount === undefined
    ? t("settings.sync.vault.rowNoCount", { device, date })
    : t("settings.sync.vault.row", { device, date, files: vault.fileCount });
}

/** The engine counts in English; say the same counts in the app's language. */
export function linkSummary(summary: string, t: Translate): string {
  const counts = /(\d+) the same, (\d+) will download, (\d+) will upload, (\d+) differ/.exec(summary);
  if (!counts) return summary;
  const [, same, download, upload, differ] = counts;
  return t("settings.sync.vault.linkSummary", { same: same!, download: download!, upload: upload!, differ: differ! });
}

export function createVaultFlow(send: (command: string, args?: Record<string, unknown>) => Promise<unknown>, root: string) {
  let preview: VaultPreview | null = null;
  let confirmed = false;
  return {
    async detect() { return send("sync.vault.detect", { root }) as Promise<VaultDetection | null>; },
    async turnOn(notSynced: boolean) { return send("sync.vault.turnOn", { root, confirmNotSynced: notSynced }); },
    async list() { return send("sync.vault.list") as Promise<VaultFact[]>; },
    async preview(vaultId: string, notSynced: boolean) {
      preview = await send("sync.vault.previewLink", { root, vaultId, confirmNotSynced: notSynced }) as VaultPreview;
      confirmed = false;
      return preview;
    },
    async confirm() {
      if (!preview || confirmed) return false;
      confirmed = true;
      await send("sync.vault.confirmLink", { previewId: preview.previewId });
      return true;
    },
    cancel() { preview = null; },
  };
}

/** U8 nit b: after Accept, wait for the accepted vault to appear in the list. */
export async function waitForVault(
  load: () => Promise<VaultFact[]>,
  vaultId: string,
  options: { timeoutMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; shouldStop?: () => boolean } = {},
): Promise<VaultFact | null> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 1_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (options.shouldStop?.()) return null;
    const list = await load();
    const found = list.find((vault) => vault.vaultId === vaultId);
    if (found) return found;
    if (Date.now() >= deadline) return null;
    await sleep(intervalMs);
  }
}
