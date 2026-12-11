/**
 * Which folder a binding belongs to (`spec/sync-manifest` §9, #abdpia7m). A
 * binding is found by path, and another folder can appear at that path. Its old
 * index would then read as "everything was deleted here". So the folder holds a
 * random id that the binding repeats. The file is never synced (§6.1).
 */
import { randomBytes } from "./platform-crypto.js";
import { mkdir, open, readFile, rename, stat } from "./platform-fs.js";
import { join } from "./platform-path.js";
import { isTrashPath } from "./decide.js";
import { bytesToBase64Url, bytesToHex } from "./encoding.js";
import type { IndexRow } from "./local-index.js";
import type { ScannedFile } from "./scan.js";
import { EngineError } from "./types.js";

/** Another folder is at the binding's path. Nothing syncs until it is linked again. */
export const FOLDER_REPLACED = "folder_replaced";
/** Nothing is at the binding's path (an unplugged drive). */
export const FOLDER_MISSING = "folder_missing";

const missing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(String((error as { code?: unknown } | null)?.code));

/** The folder's id, or null when it has none. Throws when it can't be read: that is not another folder. */
export async function readFolderId(root: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(join(root, ".gumply", "sync-folder.json"), "utf8");
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
  try {
    const raw = JSON.parse(text) as { v?: unknown; id?: unknown } | null;
    return raw?.v === 1 && typeof raw.id === "string" && raw.id ? raw.id : null;
  } catch {
    return null;
  }
}

/** The folder's id, made if it has none or if another folder's binding already uses it (a copied folder). */
export async function ensureFolderId(root: string, usedElsewhere: ReadonlySet<string>): Promise<string> {
  const existing = await readFolderId(root);
  if (existing && !usedElsewhere.has(existing)) return existing;
  const id = bytesToBase64Url(randomBytes(16));
  const dir = join(root, ".gumply");
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `.~gumply-${bytesToHex(randomBytes(8))}.tmp`);
  const handle = await open(temp, "w");
  try {
    await handle.writeFile(JSON.stringify({ v: 1, id }), "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, join(dir, "sync-folder.json"));
  return id;
}

/** Throws unless the folder at `root` is the one with this id. Null: no folder is the right one. */
export async function assertFolder(root: string, folderId: string | null): Promise<void> {
  if (folderId !== null && (await readFolderId(root)) === folderId) return;
  const there = await stat(root).then(() => true, (error: unknown) => {
    if (missing(error)) return false;
    throw error;
  });
  throw new EngineError(there ? FOLDER_REPLACED : FOLDER_MISSING);
}

/**
 * Whether the index still describes this folder, for a binding made before
 * folder ids. At least half of its files must still be there, by path or by
 * content: edits and renames keep that true, and another vault that only shares
 * a few starter pages doesn't reach it.
 */
export function indexFitsFolder(rows: readonly IndexRow[], files: readonly ScannedFile[]): boolean {
  const known = rows.filter((row) => row.base !== null && !isTrashPath(row.path) && !row.path.startsWith(".gumply/"));
  const paths = new Set(files.map((file) => file.path));
  const hashes = new Set(files.map((file) => file.hash));
  const found = known.filter((row) => paths.has(row.localPath) || hashes.has(row.base!));
  return found.length * 2 >= known.length;
}
