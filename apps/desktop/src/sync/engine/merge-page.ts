/**
 * Page merge (`spec/sync-manifest` §7.3, `page` row): diff3 by line for the
 * body, key by key for frontmatter through core's byte-preserving writer.
 * Pure; fails with `{ok:false}` on a real conflict.
 */
import {
  parseFrontmatter,
  parseNoteTemplate,
  serializeNoteLike,
  type Frontmatter,
} from "@gumply/core";

export type MergeResult = { ok: true; bytes: Uint8Array } | { ok: false };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function splitLines(text: string): string[] {
  return text.split("\n");
}

interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

/**
 * The LCS table is quadratic; cap it and fail closed (a conflict copy, never
 * a wrong merge) for pages whose edit problem is too large.
 */
export const MAX_DIFF_CELLS = 4_000_000;

/** LCS-based diff: hunks replacing base[start,end) with target lines; null when too large. */
export function diffHunks(base: readonly string[], target: readonly string[]): Hunk[] | null {
  const n = base.length;
  const m = target.length;
  if ((n + 1) * (m + 1) > MAX_DIFF_CELLS) return null;
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] = base[i] === target[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: Hunk | null = null;
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === target[j]) {
      if (open) {
        hunks.push(open);
        open = null;
      }
      i += 1;
      j += 1;
      continue;
    }
    if (!open) open = { start: i, end: i, lines: [] };
    if (j < m && (i >= n || table[i]![j + 1]! >= table[i + 1]![j]!)) {
      open.lines.push(target[j]!);
      j += 1;
    } else {
      i += 1;
      open.end = i;
    }
  }
  if (open) hunks.push(open);
  return hunks;
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

/** Overlap, or an insertion touching another hunk's range, conflicts. */
function hunksConflict(a: Hunk, b: Hunk): boolean {
  const aInsert = a.start === a.end;
  const bInsert = b.start === b.end;
  if (a.start < b.end && b.start < a.end) return true;
  if (aInsert && bInsert) return a.start === b.start;
  if (aInsert) return a.start >= b.start && a.start <= b.end;
  if (bInsert) return b.start >= a.start && b.start <= a.end;
  return false;
}

/** Apply both sides' hunks to base; `null` on an overlapping conflicting edit. */
export function diff3Lines(base: readonly string[], local: readonly string[], remote: readonly string[]): string[] | null {
  const localHunks = diffHunks(base, local);
  const remoteHunks = diffHunks(base, remote);
  if (localHunks === null || remoteHunks === null) return null;
  const merged: Hunk[] = [];
  let li = 0;
  let ri = 0;
  while (li < localHunks.length || ri < remoteHunks.length) {
    const nextLocal = localHunks[li];
    const nextRemote = remoteHunks[ri];
    if (!nextRemote || (nextLocal && nextLocal.start < nextRemote.start)) {
      merged.push(nextLocal!);
      li += 1;
      continue;
    }
    if (!nextLocal || nextRemote.start < nextLocal.start) {
      merged.push(nextRemote);
      ri += 1;
      continue;
    }
    // Same range and same bytes collapse; anything touching or overlapping
    // conflicts, as diff3 does (a wrong silent merge is worse).
    if (nextLocal.start === nextRemote.start && nextLocal.end === nextRemote.end && sameLines(nextLocal.lines, nextRemote.lines)) {
      merged.push(nextLocal);
      li += 1;
      ri += 1;
      continue;
    }
    if (!(nextLocal.end < nextRemote.start || nextRemote.end < nextLocal.start)) return null;
    merged.push(nextLocal, nextRemote);
    li += 1;
    ri += 1;
  }

  const sorted = merged.sort((a, b) => a.start - b.start || a.end - b.end);
  // Adjacent replacements are fine; an insertion touching a range conflicts.
  for (let index = 1; index < sorted.length; index += 1) {
    if (hunksConflict(sorted[index - 1]!, sorted[index]!)) return null;
  }
  const out: string[] = [];
  let cursor = 0;
  for (const hunk of sorted) {
    out.push(...base.slice(cursor, hunk.start), ...hunk.lines);
    cursor = hunk.end;
  }
  out.push(...base.slice(cursor));
  return out;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

function hasKey(frontmatter: Frontmatter, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(frontmatter, key) && frontmatter[key] !== undefined;
}

/** Key-level frontmatter merge; `null` on the same key changed differently. */
export function mergeFrontmatter(
  base: Frontmatter,
  local: Frontmatter,
  remote: Frontmatter,
): { ok: true; merged: Frontmatter; changed: string[] } | { ok: false } {
  const keys = new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
  const merged: Frontmatter = {};
  const changed: string[] = [];
  for (const key of keys) {
    const b = hasKey(base, key) ? base[key] : undefined;
    const l = hasKey(local, key) ? local[key] : undefined;
    const r = hasKey(remote, key) ? remote[key] : undefined;
    const localSame = sameValue(l, b);
    const remoteSame = sameValue(r, b);

    let value: unknown;
    if (localSame && remoteSame) value = b;
    else if (localSame) value = r;
    else if (remoteSame) value = l;
    else if (sameValue(l, r)) value = l;
    else return { ok: false };

    if (!sameValue(value, l)) changed.push(key);
    if (value !== undefined) merged[key] = value;
  }
  return { ok: true, merged, changed };
}

/** Merge one page. Exact byte equality shortcuts keep both properties. */
export function mergePage(base: Uint8Array, local: Uint8Array, remote: Uint8Array): MergeResult {
  if (equalBytes(local, remote)) return { ok: true, bytes: local.slice() };
  if (equalBytes(local, base)) return { ok: true, bytes: remote.slice() };
  if (equalBytes(remote, base)) return { ok: true, bytes: local.slice() };

  let baseText: string;
  let localText: string;
  let remoteText: string;
  try {
    baseText = decoder.decode(base);
    localText = decoder.decode(local);
    remoteText = decoder.decode(remote);
  } catch {
    // Invalid UTF-8 must never be rewritten as U+FFFD.
    return { ok: false };
  }

  const baseNote = parseFrontmatter(baseText);
  const localNote = parseFrontmatter(localText);
  const remoteNote = parseFrontmatter(remoteText);

  const frontmatter = mergeFrontmatter(baseNote.frontmatter, localNote.frontmatter, remoteNote.frontmatter);
  if (!frontmatter.ok) return { ok: false };

  const body = diff3Lines(
    splitLines(baseNote.content),
    splitLines(localNote.content),
    splitLines(remoteNote.content),
  );
  if (body === null) return { ok: false };

  const template = parseNoteTemplate(localText);
  const text = serializeNoteLike(template, frontmatter.merged, body.join("\n"), frontmatter.changed, []);
  return { ok: true, bytes: encoder.encode(text) };
}
