/** Folder-sync detection (`spec/sync-manifest` §10, plan/sync §8). */
import { stat } from "node:fs/promises";
import { basename, join, normalize } from "node:path";

export type FolderSyncTool = "syncthing" | "dropbox" | "icloud" | "onedrive" | "nextcloud" | "yandex";

const exists = async (path: string) => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

const hasComponent = (path: string, component: string) =>
  normalize(path)
    .split(/[\\/]+/)
    .some((part) => part.toLowerCase() === component.toLowerCase());

/**
 * Recognise a folder that another sync tool already manages:
 * - Syncthing: a `.stfolder` marker (its "folder marker").
 * - Dropbox: `.dropbox` (root marker) or `.dropbox.cache` (cache dir).
 * - iCloud Drive: the macOS `Library/Mobile Documents` / `Mobile Documents/com~apple~CloudDocs`
 *   path, or a Windows path containing `iCloudDrive`.
 * - OneDrive: the `OneDrive`/`OneDriveCommercial`/`OneDriveConsumer` root from the
 *   environment, or a path component named OneDrive.
 * - Nextcloud: a path component named Nextcloud (its sync root).
 * - Yandex.Disk: a path component named Yandex.Disk.
 */
export async function detectFolderSync(root: string, env: NodeJS.ProcessEnv = process.env): Promise<FolderSyncTool | null> {
  if (await exists(join(root, ".stfolder"))) return "syncthing";
  if ((await exists(join(root, ".dropbox"))) || (await exists(join(root, ".dropbox.cache")))) return "dropbox";
  const normalized = normalize(root);
  if (normalized.includes(`Library${normalize("/")}Mobile Documents`) || hasComponent(normalized, "com~apple~CloudDocs") || hasComponent(normalized, "iCloudDrive")) {
    return "icloud";
  }
  const oneDriveRoots = [env.OneDrive, env.OneDriveCommercial, env.OneDriveConsumer].filter(Boolean) as string[];
  if (oneDriveRoots.some((base) => normalized.toLowerCase().startsWith(normalize(base).toLowerCase()))) return "onedrive";
  if (
    normalize(normalized)
      .split(/[\\/]+/)
      .some((part) => part.toLowerCase().startsWith("onedrive"))
  ) {
    return "onedrive";
  }
  if (hasComponent(normalized, "Nextcloud")) return "nextcloud";
  if (hasComponent(normalized, "Yandex.Disk")) return "yandex";
  return null;
}

/** The message key plan/sync §8 wants for a detected tool. */
export function folderSyncMessageKey(tool: FolderSyncTool): string {
  return `sync.folderSync.${tool}`;
}

export { basename };
