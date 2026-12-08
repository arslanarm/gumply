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
export function resolveNameClashes(
  changes: readonly Change[],
  existingPaths: ReadonlySet<string>,
  deviceName: string,
  now = new Date(),
): Change[] {
  const used = new Set([...existingPaths].map(fold));
  return changes.map((change) => {
    if (change.op !== "put" && change.op !== "move" && change.op !== "dir" && change.op !== "rmdir") return change;
    let path = change.path;
    if (change.op === "put" || change.op === "move" || change.op === "dir") {
      const clash = !isPortablePath(path) || used.has(fold(path));
      if (clash) {
        let candidate = conflictCopyName(path, deviceName, now);
        let n = 2;
        while (used.has(fold(candidate))) {
          const dot = candidate.lastIndexOf(".");
          candidate = dot > 0 ? `${candidate.slice(0, dot)} ${n}${candidate.slice(dot)}` : `${candidate} ${n}`;
          n += 1;
        }
        path = candidate;
      }
      used.add(fold(path));
    }
    return { ...change, path };
  });
}
