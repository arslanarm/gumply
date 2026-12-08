/** The vault tree E7 syncs (`spec/sync-manifest` §6.1, §9). Read-only. */
import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { FileKind } from "./types.js";

export const MAX_SYNC_BYTES = 100 * 1024 * 1024;

export interface ScannedFile {
  /** Vault-relative, `/`-separated, observed spelling. */
  path: string;
  kind: FileKind;
  hash: string;
  size: number;
  bytes: Uint8Array;
}

const GUMPLY_FILES = new Set(["graph.json", "types.json", "sync-dismissed.json", "rename-pending.json", "demo-seeded.json"]);

function kindOf(path: string): FileKind {
  if (path.startsWith(".gumply/ink/") && path.endsWith(".json")) return "ink";
  if (path.startsWith(".gumply/") && path.endsWith(".json")) return "settings";
  if (path.startsWith(".obsidian/")) return "obsidian";
  if (/\.canvas$/i.test(path)) return "board";
  if (/\.base$/i.test(path)) return "base";
  if (/\.md$/i.test(path)) return "page";
  return "file";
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
  tooLarge: string[];
}

/** Walk the vault, newest bytes per synced file; symlinks and the unsynced lists are skipped. */
export async function scanVault(root: string): Promise<ScanResult> {
  const files: ScannedFile[] = [];
  const tooLarge: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!allowed(rel)) continue;
        await walk(full);
        continue;
      }
      if (!entry.isFile() || !allowed(rel)) continue;
      const info = await lstat(full).catch(() => null);
      if (!info) continue;
      if (info.size > MAX_SYNC_BYTES) {
        tooLarge.push(rel);
        continue;
      }
      const bytes = new Uint8Array(await readFile(full));
      files.push({
        path: rel,
        kind: kindOf(rel),
        hash: createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
        bytes,
      });
    }
  };
  await walk(root);
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), tooLarge };
}
