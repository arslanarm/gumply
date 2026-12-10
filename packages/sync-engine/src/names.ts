/** Portable paths and conflict-copy names (`spec/sync-manifest` §6.3, §6.5). */
import { EngineError, type Change } from "./types.js";

import { conflictCopyName } from "./conflict-copy.js";
import { utf8Length } from "./encoding.js";

export { conflictCopyName };

/** A path valid on Windows, macOS and Linux (each component ≤255 UTF-8 bytes). */
export function isPortablePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\")) return false;
  for (const part of path.split("/")) {
    if (!part || part === "." || part === "..") return false;
    if (/[<>:"|?*\u0000-\u001f]/.test(part)) return false;
    if (/[. ]$/.test(part)) return false;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) return false;
    if (utf8Length(part) > 255) return false;
  }
  return true;
}

const fold = (path: string) => path.normalize("NFC").toLowerCase();

export interface Rename {
  fileId: string;
  from: string;
  to: string;
}

export interface NamedChanges {
  changes: Change[];
  /** Local files E7 (or the E5 port) must move before the POST. */
  renamed: Rename[];
}

/**
 * Rename non-portable or clashing local paths to conflict copies before the
 * commit. A clash is equal after NFC + case folding with a *different* file id
 * (against the manifest or another change in this round). Returns the rewritten
 * changes plus the local moves the caller must perform.
 */
export function resolveNameClashes(
  changes: readonly Change[],
  existing: ReadonlyMap<string, string>,
  deviceName: string,
  now = new Date(),
): NamedChanges {
  const used = new Map(existing);
  const usedNames: string[] = [];
  const renamed: Rename[] = [];
  const output = changes.map((change) => {
    if (change.op !== "put" && change.op !== "move" && change.op !== "dir") return change;
    const original = change.path;
    const ownId = change.op === "dir" ? null : change.fileId;
    const owner = used.get(fold(original));
    const clash = !isPortablePath(original) || (owner !== undefined && owner !== ownId);
    let path = original;
    if (clash) {
      let candidate = conflictCopyName(original, deviceName, now, usedNames);
      while (used.has(fold(candidate))) {
        // conflictCopyName compares base names; never push the folder with it.
        usedNames.push(candidate.slice(candidate.lastIndexOf("/") + 1));
        candidate = conflictCopyName(original, deviceName, now, usedNames);
      }
      usedNames.push(candidate.slice(candidate.lastIndexOf("/") + 1));
      path = candidate;
      if (ownId) renamed.push({ fileId: ownId, from: original, to: path });
    }
    used.set(fold(path), ownId ?? `folder:${fold(path)}`);
    return { ...change, path };
  });
  return { changes: output, renamed };
}
