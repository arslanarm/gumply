/**
 * #sedjmvjg: recorded origin of a conflict copy (format v1).
 *
 * A copy keeps the origin page's fileId and the version it holds (`base`: SHA-256 of the copy's
 * own bytes at creation, immutable). It rides on `Change.put`, `ManifestEntry` and `IndexRow`.
 * `seq` is the server commit sequence that first stored the copy, for ordering same-conflict
 * copies by server arrival rather than client clocks. Older copies lack these fields and use the
 * legacy name/hash/clock path.
 */
import { atomicWrite } from "./fs-retry.js";
import { readFile } from "./platform-fs.js";
import { join } from "./platform-path.js";

export const COPY_ORIGIN_VERSION = 1;
export const CONFLICT_ORIGINS_FILE = "conflict-origins.json";

export interface CopyOrigin {
  v: 1;
  /** Origin page fileId at the time the copy was made. */
  of: string;
  /** SHA-256 hex of the version the copy holds; immutable even if the copy is later edited. */
  base: string;
  /** Server commit sequence of the put that first stored this copy. */
  seq?: number;
}

export type CopyOriginIgnored = "unknown_version" | "malformed";

const HASH = /^[0-9a-f]{64}$/;

/** Read a `copy` field; null when absent, `ignored` when malformed or an unknown version. */
export function readCopyOrigin(value: unknown): { copy: CopyOrigin } | { ignored: CopyOriginIgnored } | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ignored: "malformed" };
  const row = value as Partial<CopyOrigin>;
  if (row.v !== COPY_ORIGIN_VERSION) return { ignored: typeof row.v === "number" ? "unknown_version" : "malformed" };
  if (typeof row.of !== "string" || row.of.length === 0 || row.of.length > 128) return { ignored: "malformed" };
  if (typeof row.base !== "string" || !HASH.test(row.base)) return { ignored: "malformed" };
  if (row.seq !== undefined && (!Number.isSafeInteger(row.seq) || (row.seq as number) < 1)) return { ignored: "malformed" };
  return { copy: { v: COPY_ORIGIN_VERSION, of: row.of, base: row.base, ...(row.seq !== undefined ? { seq: row.seq } : {}) } };
}

/** The valid copy origin, or undefined when missing/invalid/unknown version. */
export function keptCopyOrigin(value: unknown): CopyOrigin | undefined {
  const read = readCopyOrigin(value);
  return read && "copy" in read ? read.copy : undefined;
}

function sameCopyOrigin(origin: CopyOrigin): CopyOrigin {
  return { v: COPY_ORIGIN_VERSION, of: origin.of, base: origin.base, ...(origin.seq !== undefined ? { seq: origin.seq } : {}) };
}

export interface ConflictOriginEntry {
  path: string;
  origin: CopyOrigin;
}

export type ConflictOriginsProblem = "read" | "parse" | "version" | "malformed";

function originsPath(bindingDir: string): string {
  return join(bindingDir, CONFLICT_ORIGINS_FILE);
}

/**
 * #sedjmvjg: app-data handoff for copies written outside a sync round (live join / outside write).
 * Missing is normal (empty). An unreadable or invalid file is ignored with a problem code: the
 * round falls back to the legacy copy rule and never fails over it.
 */
export async function loadConflictOrigins(bindingDir: string): Promise<{ entries: Map<string, CopyOrigin>; problem?: ConflictOriginsProblem }> {
  let raw: string;
  try {
    raw = await readFile(originsPath(bindingDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: new Map() };
    return { entries: new Map(), problem: "read" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { entries: new Map(), problem: "parse" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { entries: new Map(), problem: "malformed" };
  const file = parsed as { v?: unknown; copies?: unknown };
  if (file.v !== 1) return { entries: new Map(), problem: "version" };
  if (!Array.isArray(file.copies)) return { entries: new Map(), problem: "malformed" };
  const entries = new Map<string, CopyOrigin>();
  for (const item of file.copies) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { entries: new Map(), problem: "malformed" };
    const row = item as { path?: unknown; of?: unknown; base?: unknown; seq?: unknown };
    if (typeof row.path !== "string" || row.path.length === 0) return { entries: new Map(), problem: "malformed" };
    const read = readCopyOrigin({ v: COPY_ORIGIN_VERSION, of: row.of, base: row.base, ...(row.seq !== undefined ? { seq: row.seq } : {}) });
    if (!read || !("copy" in read)) return { entries: new Map(), problem: "malformed" };
    entries.set(row.path, read.copy);
  }
  return { entries };
}

/** Remove consumed handoff entries after the round attached them; leaves other entries intact. */
export async function consumeConflictOrigins(bindingDir: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const loaded = await loadConflictOrigins(bindingDir);
  if (loaded.problem) return;
  const remove = new Set(paths);
  const keep = [...loaded.entries.entries()].filter(([path]) => !remove.has(path));
  if (keep.length === loaded.entries.size) return;
  const copies = keep.map(([path, origin]) => ({ path, ...sameCopyOrigin(origin) }));
  await atomicWrite(originsPath(bindingDir), JSON.stringify({ v: 1, copies }));
}
