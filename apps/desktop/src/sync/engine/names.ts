/** Portable paths and conflict-copy names (`spec/sync-manifest` §6.3, §6.5). */
import { EngineError, type Change } from "./types.js";

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const BAD_CHARS = /[<>:"|?*\u0000-\u001f]/;

/** A path valid on Windows, macOS and Linux (each component ≤255 UTF-8 bytes). */
export function isPortablePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\")) return false;
  for (const part of path.split("/")) {
    if (!part || part === "." || part === "..") return false;
    if (BAD_CHARS.test(part)) return false;
    if (/[. ]$/.test(part)) return false;
    if (WINDOWS_RESERVED.test(part)) return false;
    if (Buffer.byteLength(part, "utf8") > 255) return false;
  }
  return true;
}

const fold = (path: string) => path.normalize("NFC").toLowerCase();

/** `<stem> (Gumply sync conflict YYYY-MM-DD HHMMSS Device)<ext>`, UTC. */
export function conflictCopyName(path: string, deviceName: string, now = new Date()): string {
  if (!path) throw new EngineError("bad_path");
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const name = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
  const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const device = deviceName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").trim().slice(0, 40);
  const suffix = ` (Gumply sync conflict ${date} ${time}${device ? ` ${device}` : ""})`;
  let shortStem = stem;
  while (Buffer.byteLength(shortStem + suffix + ext, "utf8") > 120) shortStem = shortStem.slice(0, -1);
  return `${dir}${shortStem}${suffix}${ext}`;
}

/**
 * Rename non-portable or clashing local paths to conflict copies before the
 * commit. A clash is equal after NFC + case folding (against existing paths or
 * another change in this round). Returns the rewritten changes.
 */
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
  const renamed: Rename[] = [];
  const output = changes.map((change) => {
    if (change.op !== "put" && change.op !== "move" && change.op !== "dir") return change;
    const original = change.path;
    const ownId = change.op === "dir" ? null : change.fileId;
    const owner = used.get(fold(original));
    const clash = !isPortablePath(original) || (owner !== undefined && owner !== ownId);
    let path = original;
    if (clash) {
      let candidate = conflictCopyName(original, deviceName, now);
      let n = 2;
      while (used.has(fold(candidate))) {
        const dot = candidate.lastIndexOf(".");
        const tagged = dot > 0 ? `${candidate.slice(0, dot)} ${n}${candidate.slice(dot)}` : `${candidate} ${n}`;
        candidate = tagged;
        n += 1;
      }
      path = candidate;
      if (ownId) renamed.push({ fileId: ownId, from: original, to: path });
    }
    used.set(fold(path), ownId ?? `folder:${fold(path)}`);
    return { ...change, path };
  });
  return { changes: output, renamed };
}
