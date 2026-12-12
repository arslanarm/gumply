/** The vault tree E7 syncs (`spec/sync-manifest` §6.1, §9). Read-only. */
import { createHash } from "./platform-crypto.js";
import { createReadStream } from "./platform-fs.js";
import { lstat, readFile, readdir } from "./platform-fs.js";
import { join, relative } from "./platform-path.js";
import { platform } from "./platform.js";
import type { FileKind } from "./types.js";

export const MAX_SYNC_BYTES = 100 * 1024 * 1024;
export const STREAM_SCAN_BYTES = 8 * 1024 * 1024;

export interface ScannedFile {
  /** Vault-relative, `/`-separated, observed spelling. */
  path: string;
  kind: FileKind;
  hash: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  /** When the hash was made (for the racy-stat window). */
  scanAt: number;
  /** Absent when the hash was reused from the index (bytes were not read). */
  bytes?: Uint8Array;
  /** A read disagreed with the scan hash: skip this file for the round. */
  stale?: boolean;
}

export interface ScanCacheEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  hash: string;
  scanAt: number;
}

const GUMPLY_FILES = new Set(["graph.json", "types.json", "sync-dismissed.json", "rename-pending.json", "demo-seeded.json", "vault.json"]);

/** A vault path's kind (`.md` a page, `.gumply/ink/*.json` ink, …); also what logs say instead of a note's name. */
export function kindOf(path: string): FileKind {
  if (path.startsWith(".gumply/ink/") && path.endsWith(".json")) return "ink";
  if (path.startsWith(".gumply/") && path.endsWith(".json")) return "settings";
  if (path.startsWith(".obsidian/")) return "obsidian";
  if (/\.canvas$/i.test(path)) return "board";
  if (/\.base$/i.test(path)) return "base";
  if (/\.md$/i.test(path)) return "page";
  return "file";
}

/** What this version syncs (§6.1). A newer version may sync more: see `isSyncedPath`'s use in the round. */
export function isSyncedPath(path: string): boolean {
  return allowed(path);
}

function allowed(path: string): boolean {
  const parts = path.split("/");
  const top = parts[0]!;
  if (parts.some((part) => /^\.~gumply-.*\.tmp$/.test(part))) return false;
  if (path === ".gumply" || path === ".gumply/ink") return true;
  if (path.startsWith(".trash/") || path === ".trash") return true;
  if (top === ".gumply") {
    if (parts[1] === "ink") return parts.length === 3 && path.endsWith(".json");
    return parts.length === 2 && GUMPLY_FILES.has(parts[1]!);
  }
  if (top === ".obsidian") {
    if (parts.length === 2 && /^workspace.*\.json$/i.test(parts[1]!)) return false;
    if (parts[1] === "cache") return false;
    return !parts.slice(1).some((part) => part.startsWith("."));
  }
  // Every other dot-name and node_modules is refused at any depth (§6.1).
  if (parts.some((part) => part.startsWith(".") || part === "node_modules")) return false;
  return true;
}

export interface ScanResult {
  files: ScannedFile[];
  /** Empty plain folders (§6.1). */
  folders: Set<string>;
  tooLarge: string[];
}

/** Walk the vault, newest bytes per synced file; symlinks and the unsynced lists are skipped. */
export async function scanVault(
  root: string,
  cache: ReadonlyMap<string, ScanCacheEntry> = new Map(),
  now = Date.now(),
  readBytes: (path: string) => Promise<Uint8Array> = readFile,
): Promise<ScanResult> {
  const files: ScannedFile[] = [];
  const folders = new Set<string>();
  const tooLarge: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const relDir = prefix;
    const hasSynced = entries.some((entry) => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) return false;
      if (!allowed(rel)) return false;
      return entry.isDirectory() || entry.isFile();
    });
    if (relDir && !hasSynced && allowed(relDir) && !relDir.startsWith(".gumply") && !relDir.startsWith(".obsidian") && !relDir.startsWith(".trash")) {
      folders.add(relDir);
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(platform().path.sep).join("/");
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!allowed(rel)) continue;
        await walk(full, rel);
        continue;
      }
      if (!entry.isFile() || !allowed(rel)) continue;
      const info = await lstat(full).catch(() => null);
      if (!info) continue;
      if (info.size > MAX_SYNC_BYTES) {
        tooLarge.push(rel);
        continue;
      }
      const last = cache.get(rel);
      const reusable =
        last !== undefined &&
        last.size === info.size &&
        last.mtimeMs === info.mtimeMs &&
        last.ctimeMs === info.ctimeMs &&
        last.ino === info.ino &&
        Math.abs(info.mtimeMs - last.scanAt) > 2000 &&
        Math.abs(info.ctimeMs - last.scanAt) > 2000;
      if (reusable) {
        files.push({ path: rel, kind: kindOf(rel), hash: last.hash, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, scanAt: last.scanAt });
        continue;
      }
      if (info.size > STREAM_SCAN_BYTES) {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(full)) hash.update(chunk as Uint8Array);
        files.push({
          path: rel,
          kind: kindOf(rel),
          hash: hash.digest("hex"),
          size: info.size,
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
          ino: info.ino,
          scanAt: now,
        });
        continue;
      }
      const bytes = new Uint8Array(await readBytes(full));
      files.push({
        path: rel,
        kind: kindOf(rel),
        hash: createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
        ino: info.ino,
        scanAt: now,
        bytes,
      });
    }
  };
  await walk(root, "");
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), folders, tooLarge };
}
