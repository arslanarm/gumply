import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DeleteSource } from "@gumply/core";
import { writeAtomic } from "./temp-files.js";

/**
 * The local record of every Trash action (#2cj8pk4g): when a user says "my note
 * vanished and I did nothing", the source says which path did it. Gumply's own
 * file, capped and best-effort: a delete never fails because of it.
 */
export const DELETE_LOG_FILE = ".gumply/delete-log.jsonl";
export const DELETE_LOG_MAX_LINES = 1000;
export const DELETE_LOG_MAX_BYTES = 256 * 1024;
/** Trim only once the file is about twice the cap, so the normal path is one append. */
export const DELETE_LOG_TRIM_AT_BYTES = 2 * DELETE_LOG_MAX_BYTES;

export interface DeleteLogEntry {
  time: string;
  id: string;
  /** Vault-relative path that went to the Trash (a page's file, or a folder's directory). */
  file: string;
  trashId: string;
  source: DeleteSource;
}

const SOURCES: readonly DeleteSource[] = [
  "sidebar",
  "header/menu",
  "palette",
  "keyboard",
  "mcp",
  "conflict-copy",
  "database",
  "api",
];

/** The client's source, or `api` when it is missing or unknown (MCP and older clients). */
export function deleteSource(value: unknown): DeleteSource {
  return typeof value === "string" && (SOURCES as readonly string[]).includes(value)
    ? (value as DeleteSource)
    : "api";
}

/** The last `DELETE_LOG_MAX_LINES` lines, and at most `DELETE_LOG_MAX_BYTES` from the oldest side. */
function capped(lines: readonly string[]): string[] {
  const kept = lines.slice(-DELETE_LOG_MAX_LINES);
  let bytes = kept.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
  let start = 0;
  while (bytes > DELETE_LOG_MAX_BYTES && start < kept.length - 1) {
    bytes -= Buffer.byteLength(kept[start]!) + 1;
    start += 1;
  }
  return kept.slice(start);
}

/**
 * Append one line to `<vault>/.gumply/delete-log.jsonl`, trimming the oldest only once the file
 * passes `DELETE_LOG_TRIM_AT_BYTES`. The normal path is a single `appendFile` (O_APPEND): small
 * appends are effectively atomic, so the app and a separate MCP process can delete at the same
 * moment without losing each other's line. Never throws.
 *
 * A trim reads, caps and atomically replaces the file; if another delete appends between that read
 * and the rename, its line can be lost. That is acceptable for a diagnostic log (the next line is
 * always recorded), and far simpler than a lock file in a vault that may be synced.
 */
export async function appendDeleteLog(
  root: string,
  entry: Omit<DeleteLogEntry, "time"> & { time?: string },
): Promise<void> {
  const file = join(root, DELETE_LOG_FILE);
  // Exactly these fields, written explicitly: no note text can slip into the log.
  const line = JSON.stringify({
    time: entry.time ?? new Date().toISOString(),
    id: entry.id,
    file: entry.file,
    trashId: entry.trashId,
    // `sync` is internal (E5's port); a client's `source: "sync"` is logged as api.
    source: entry.source === "sync" ? "sync" : deleteSource(entry.source),
  });
  try {
    await mkdir(dirname(file), { recursive: true });
    await appendFile(file, `${line}\n`);
    const info = await stat(file).catch(() => null);
    if (!info || info.size <= DELETE_LOG_TRIM_AT_BYTES) return;
    const existing = await readFile(file, "utf8");
    const lines = existing.split("\n").filter((value) => value.trim().length > 0);
    const kept = capped(lines);
    await writeAtomic(file, kept.length > 0 ? `${kept.join("\n")}\n` : "");
  } catch (error) {
    console.warn(
      `[gumply] delete log write failed:`,
      error instanceof Error ? error.message : error,
    );
  }
}
