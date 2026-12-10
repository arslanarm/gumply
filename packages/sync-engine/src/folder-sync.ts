/** Folder-sync detection (`spec/sync-manifest` §10, plan/sync §8). */
import { readdir, stat } from "./platform-fs.js";
import { dirname, join, normalize, resolve } from "./platform-path.js";

export type FolderSyncTool = "syncthing" | "dropbox" | "icloud" | "onedrive" | "nextcloud" | "yandex";
export type FolderSyncLevel = "block" | "warn";
export interface FolderSyncDetection {
  tool: FolderSyncTool;
  level: FolderSyncLevel;
  /** The folder that carries the marker (a parent of the vault, or the vault). */
  at: string;
}

const exists = async (path: string) => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};
const isFile = async (path: string) => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};
const isDirectory = async (path: string) => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

async function nextcloudMarker(dir: string): Promise<boolean> {
  try {
    const names = await readdir(dir);
    return names.some((name) => (name.startsWith(".sync_") && name.endsWith(".db")) || name === ".owncloudsync.log");
  } catch {
    return false;
  }
}

function ancestors(root: string): string[] {
  const chain: string[] = [];
  let current = resolve(root);
  for (;;) {
    chain.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return chain;
}

const parts = (path: string) => normalize(path).split(/[\\/]+/).filter(Boolean);
const startsOneDrive = (part: string) => /^OneDrive(?:$| - )/i.test(part);

/**
 * Detect another sync tool. **Block** comes from a marker (checked in the vault
 * and every parent) or an OS sync root; **warn** is only a name guess, so the
 * UI can offer "This folder isn't synced by another app — continue".
 * - Syncthing: `.stfolder`; Dropbox: `.dropbox` / `.dropbox.cache`.
 * - Nextcloud: `.sync_*.db` or `.owncloudsync.log` at the sync root.
 * - OneDrive: an `OneDrive`/`OneDriveCommercial`/`OneDriveConsumer` env root.
 * - iCloud: `Library/Mobile Documents` / `com~apple~CloudDocs` / `iCloudDrive`.
 * - Warn: a path component exactly `OneDrive`, `OneDrive - <org>`, `Nextcloud`,
 *   `Yandex.Disk` or `YandexDisk`.
 */
export async function detectFolderSync(
  root: string,
  env: Record<string, string | undefined> = {},
): Promise<FolderSyncDetection | null> {
  for (const dir of ancestors(root)) {
    if (await exists(join(dir, ".stfolder"))) return { tool: "syncthing", level: "block", at: dir };
    // ~/.dropbox is Dropbox's settings *directory*; the sync-root marker is a
    // `.dropbox` *file* inside ~/Dropbox, beside the `.dropbox.cache` directory.
    if ((await isFile(join(dir, ".dropbox"))) || (await isDirectory(join(dir, ".dropbox.cache")))) {
      return { tool: "dropbox", level: "block", at: dir };
    }
    if (await nextcloudMarker(dir)) return { tool: "nextcloud", level: "block", at: dir };
  }

  const normalized = normalize(root);
  const rootParts = parts(normalized);
  if (
    normalized.includes(`Library${normalize("/")}Mobile Documents`) ||
    rootParts.some((part) => part === "com~apple~CloudDocs" || part === "iCloudDrive")
  ) {
    return { tool: "icloud", level: "block", at: root };
  }
  const oneDriveRoots = [env.OneDrive, env.OneDriveCommercial, env.OneDriveConsumer].filter(Boolean) as string[];
  if (oneDriveRoots.some((base) => normalized.toLowerCase().startsWith(normalize(base).toLowerCase()))) {
    return { tool: "onedrive", level: "block", at: root };
  }

  if (rootParts.some(startsOneDrive)) return { tool: "onedrive", level: "warn", at: root };
  if (rootParts.some((part) => part === "Nextcloud")) return { tool: "nextcloud", level: "warn", at: root };
  if (rootParts.some((part) => part === "Yandex.Disk" || part === "YandexDisk")) {
    return { tool: "yandex", level: "warn", at: root };
  }
  return null;
}

/** The message key plan/sync §8 wants for a detected tool. */
export function folderSyncMessageKey(tool: FolderSyncTool): string {
  return `sync.folderSync.${tool}`;
}
