import { mkdir, readFile } from "node:fs/promises";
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

/** Append one line to `<vault>/.gumply/delete-log.jsonl`, trimming the oldest. Never throws. */
export async function appendDeleteLog(
  root: string,
  entry: Omit<DeleteLogEntry, "time"> & { time?: string },
): Promise<void> {
  try {
    const file = join(root, DELETE_LOG_FILE);
    await mkdir(dirname(file), { recursive: true });
    const line = JSON.stringify({
      time: entry.time ?? new Date().toISOString(),
      id: entry.id,
      file: entry.file,
      trashId: entry.trashId,
      source: deleteSource(entry.source),
    });
    const existing = await readFile(file, "utf8").catch(() => "");
    const lines = existing.split("\n").filter((value) => value.trim().length > 0);
    lines.push(line);
    await writeAtomic(file, `${capped(lines).join("\n")}\n`);
  } catch (error) {
    console.warn(
      `[gumply] delete log write failed:`,
      error instanceof Error ? error.message : error,
    );
  }
}
