/**
 * Gumply Sync conflict copies (`spec/sync-manifest` §6.5): the name, its UTC
 * time, the device in the copy (cleaned, at most 40 characters), the 120
 * character total and the ` 2`/` 3` collisions. Pure.
 */

export const CONFLICT_DEVICE_MAX = 40;
export const CONFLICT_NAME_MAX = 120;

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** A file name without its last extension (`Note.md` → `Note`, `.md`). */
function splitExtension(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? [name, ""] : [name.slice(0, dot), name.slice(dot)];
}

/** spec/file-format §2.2's cleaning, capped at 40 characters; empty becomes "". */
export function cleanConflictDevice(value: string): string {
  const cleaned = value
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ")
    .replace(/[^\p{L}\p{N} _.-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  return Array.from(cleaned).slice(0, CONFLICT_DEVICE_MAX).join("");
}

/** `YYYY-MM-DD` and `HHMMSS`, UTC. */
function stamp(now: Date): [string, string] {
  const iso = now.toISOString();
  return [iso.slice(0, 10), iso.slice(11, 19).replace(/:/g, "")];
}

function shorten(stem: string, length: number): string {
  return Array.from(stem).slice(0, Math.max(0, length)).join("");
}

/**
 * The conflict copy's file name beside `path`: `<stem> (Gumply sync conflict
 * <date> <time> <device>)<ext>`, shortened to 120 characters, then ` 2`, ` 3`…
 * for a name already in `taken`.
 */
export function conflictCopyName(path: string, deviceName: string, now: Date, taken: readonly string[] = []): string {
  const slash = path.lastIndexOf("/");
  const folder = slash === -1 ? "" : path.slice(0, slash + 1);
  const [name, extension] = splitExtension(slash === -1 ? path : path.slice(slash + 1));
  const device = cleanConflictDevice(deviceName);
  const [date, time] = stamp(now);
  const suffix = ` (Gumply sync conflict ${date} ${time}${device ? ` ${device}` : ""})`;
  const baseStem = name.normalize("NFC");
  for (let collision = 1; ; collision += 1) {
    const tail = collision === 1 ? "" : ` ${collision}`;
    const room = CONFLICT_NAME_MAX - Array.from(extension).length - Array.from(suffix).length - Array.from(tail).length;
    const stem = shorten(baseStem, room).replace(/[. ]+$/g, "");
    const candidate = `${stem}${suffix}${tail}${extension}`;
    if (!taken.includes(candidate) && !WINDOWS_RESERVED.test(splitExtension(candidate)[0])) return `${folder}${candidate}`;
  }
}

export interface GumplyConflictCopyName {
  /** The original's file name (no folder). */
  originalName: string;
  /** The copying device's name, when the name carries one. */
  device?: string;
  /** UTC time, `YYYY-MM-DDTHH:MM:SS`. */
  at: string;
  /** ` 2`, ` 3`… when it was a collision. */
  copy?: number;
}

const CONFLICT_COPY = /^(.+) \(Gumply sync conflict (\d{4}-\d{2}-\d{2}) (\d{6})(?: ([^()]+))?\)(?: (\d+))?$/;

/** Recognise a Gumply Sync conflict copy by its base name; null otherwise. */
export function gumplyConflictCopyOf(fileName: string): GumplyConflictCopyName | null {
  if (fileName.startsWith(".") || fileName.includes("/")) return null;
  const [stem, extension] = splitExtension(fileName);
  const match = CONFLICT_COPY.exec(stem);
  if (!match || !match[1]!.trim()) return null;
  const [, original, date, time, device, copy] = match;
  return {
    originalName: `${original!.trim()}${extension}`,
    ...(device ? { device } : {}),
    at: `${date}T${time!.slice(0, 2)}:${time!.slice(2, 4)}:${time!.slice(4, 6)}`,
    ...(copy ? { copy: Number(copy) } : {}),
  };
}
