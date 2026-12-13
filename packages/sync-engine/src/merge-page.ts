/**
 * Page merge (`spec/sync-manifest` §7.3, `page` row): diff3 by line for the
 * body, key by key for frontmatter through core's byte-preserving writer.
 * Pure; fails with `{ok:false}` on a real conflict.
 */
import { parseFrontmatter, parseNoteTemplate } from "@gumply/core";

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
  // Trim the common prefix/suffix so a few edits in a long journal stay cheap.
  let prefix = 0;
  while (prefix < base.length && prefix < target.length && base[prefix] === target[prefix]) prefix += 1;
  let baseEnd = base.length;
  let targetEnd = target.length;
  while (baseEnd > prefix && targetEnd > prefix && base[baseEnd - 1] === target[targetEnd - 1]) {
    baseEnd -= 1;
    targetEnd -= 1;
  }
  const coreBase = base.slice(prefix, baseEnd);
  const coreTarget = target.slice(prefix, targetEnd);
  const n = coreBase.length;
  const m = coreTarget.length;
  if ((n + 1) * (m + 1) > MAX_DIFF_CELLS) return null;
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i]![j] =
        coreBase[i] === coreTarget[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: Hunk | null = null;
  while (i < n || j < m) {
    if (i < n && j < m && coreBase[i] === coreTarget[j]) {
      if (open) {
        hunks.push(open);
        open = null;
      }
      i += 1;
      j += 1;
      continue;
    }
    if (!open) open = { start: prefix + i, end: prefix + i, lines: [] };
    if (j < m && (i >= n || table[i]![j + 1]! >= table[i + 1]![j]!)) {
      open.lines.push(coreTarget[j]!);
      j += 1;
    } else {
      i += 1;
      open.end = prefix + i;
    }
  }
  if (open) hunks.push(open);
  return hunks;
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, index) => line === b[index]);
}

/** A plain top-level `key: value` line safe to combine with a neighbour. */
function simpleKeyLine(line: string): boolean {
  if (line.length === 0 || /^[ \t]/.test(line) || line.startsWith("#") || /^-([ \t]|$)/.test(line)) return false;
  const match = /^([^:]+):(.*)$/.exec(line);
  if (!match) return false;
  const value = (match[2] ?? "").trim();
  return value.length > 0 && !value.startsWith("|") && !value.startsWith(">");
}

type AllowTouching = (base: readonly string[], a: Hunk, b: Hunk) => boolean;

/** Overlap always conflicts; a touching pair conflicts unless the caller allows it. */
function hunksConflict(a: Hunk, b: Hunk, allowTouching?: AllowTouching, base?: readonly string[]): boolean {
  const aInsert = a.start === a.end;
  const bInsert = b.start === b.end;
  if (a.start < b.end && b.start < a.end) return true;
  let touching: boolean;
  if (aInsert && bInsert) touching = a.start === b.start;
  else if (aInsert) touching = a.start >= b.start && a.start <= b.end;
  else if (bInsert) touching = b.start >= a.start && b.start <= a.end;
  else touching = a.end === b.start || b.end === a.start;
  if (!touching) return false;
  return !(allowTouching && base && allowTouching(base, a, b));
}

/** Apply both sides' hunks to base; `null` on an overlapping conflicting edit. */
export function diff3Lines(
  base: readonly string[],
  local: readonly string[],
  remote: readonly string[],
  allowTouching?: AllowTouching,
): string[] | null {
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
  for (let index = 1; index < sorted.length; index += 1) {
    if (hunksConflict(sorted[index - 1]!, sorted[index]!, allowTouching, base)) return null;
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

/** A date, or a date and time with its zone: without one, two devices could read different moments. */
const UPDATED_LINE = /^updated:[ \t]*(["']?)((\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?)\1[ \t]*$/;

interface UpdatedLine {
  index: number;
  line: string;
  day: string;
  time: number;
  dateOnly: boolean;
}

/** The one top-level `updated:` line with a readable date, or null. */
function updatedLine(lines: readonly string[]): UpdatedLine | null {
  const found = lines.flatMap((line, index) => (line.startsWith("updated:") ? [index] : []));
  if (found.length !== 1) return null;
  const index = found[0]!;
  const line = lines[index]!;
  const [, , value = "", day = ""] = UPDATED_LINE.exec(line) ?? [];
  const time = Date.parse(value);
  // `Date.parse` rolls February 31 over into March.
  const midnight = Date.parse(day);
  if (Number.isNaN(time) || Number.isNaN(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day) return null;
  return { index, line, day, time, dateOnly: value === day };
}

/** The later of two lines. A plain date says nothing about a time on its own day: null. */
function laterUpdated(l: UpdatedLine, r: UpdatedLine): UpdatedLine | null {
  if (l.dateOnly === r.dateOnly) return r.time > l.time ? r : l;
  if (l.day === r.day) return null;
  return r.day > l.day ? r : l;
}

/**
 * Every save stamps `updated:`, so two devices that edited one page always differ there. It's
 * not the user's text: the later date wins, and the line takes no further part in the merge.
 */
function settleUpdated(base: string[], local: string[], remote: string[]): void {
  const l = updatedLine(local);
  const r = updatedLine(remote);
  if (!l || !r || l.line === r.line) return;
  const b = updatedLine(base);
  const winner = b?.line === l.line ? r : b?.line === r.line ? l : laterUpdated(l, r);
  if (!winner) return;
  local[l.index] = winner.line;
  remote[r.index] = winner.line;
  if (b) base[b.index] = winner.line;
}

interface NoteEnvelope {
  bom: string;
  eol: string;
  finalNewline: boolean;
  blankLinesAfterFrontmatter?: number;
}

function yamlLines(yaml: string | null): string[] {
  return yaml === null ? [] : yaml.replace(/\r\n/g, "\n").split("\n");
}

function writeNoteLike(envelope: NoteEnvelope, yaml: string | null, body: string): string {
  const eol = envelope.eol;
  const bodyText = body.replace(/\r\n/g, "\n").replace(/\s+$/, "").replace(/\n/g, eol);
  if (yaml === null || yaml.trim().length === 0) {
    return `${envelope.bom}${bodyText}${envelope.finalNewline ? eol : ""}`;
  }
  const block = `${envelope.bom}---${eol}${yaml.replace(/\r?\n/g, eol)}${yaml.endsWith("\n") ? "" : eol}---${eol}`;
  if (bodyText.length === 0) return envelope.finalNewline ? block : block.slice(0, -eol.length);
  const gap = eol.repeat(envelope.blankLinesAfterFrontmatter ?? 1);
  return `${block}${gap}${bodyText}${envelope.finalNewline ? eol : ""}`;
}

/**
 * #2cfkvgw7: `page` with its own properties, file ending and BOM, but the text of `text`. A merge
 * base built this way merges the properties from `page` and the text from `text`. Null when either
 * isn't valid UTF-8.
 */
export function withTextOf(page: Uint8Array, text: Uint8Array): Uint8Array | null {
  let pageText: string;
  let textText: string;
  try {
    pageText = decoder.decode(page);
    textText = decoder.decode(text);
  } catch {
    return null;
  }
  const template = parseNoteTemplate(pageText);
  const envelope: NoteEnvelope = {
    bom: template.bom,
    eol: template.eol,
    finalNewline: template.finalNewline,
    ...(template.blankLinesAfterFrontmatter !== undefined ? { blankLinesAfterFrontmatter: template.blankLinesAfterFrontmatter } : {}),
  };
  return encoder.encode(writeNoteLike(envelope, template.yaml, parseFrontmatter(textText).content));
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
  const baseTemplate = parseNoteTemplate(baseText);
  const localTemplate = parseNoteTemplate(localText);
  const remoteTemplate = parseNoteTemplate(remoteText);

  const baseYaml = baseTemplate.yaml;
  const localYaml = localTemplate.yaml;
  const remoteYaml = remoteTemplate.yaml;

  let mergedYaml: string | null;
  if (localYaml === baseYaml) {
    // Only R changed the block: take it verbatim (comments and unknown keys too).
    mergedYaml = remoteYaml;
  } else if (remoteYaml === baseYaml) {
    mergedYaml = localYaml;
  } else {
    // Both changed it: diff3 by YAML line (keys are one per line).
    // Adjacent YAML hunks merge only when every touched line is a simple key;
    // lines inside a block list/scalar/nested map conflict.
    const simpleKeyTouching: AllowTouching = (baseLines, a, b) =>
      [...baseLines.slice(a.start, a.end), ...a.lines, ...baseLines.slice(b.start, b.end), ...b.lines].every(simpleKeyLine);
    const lines = [yamlLines(baseYaml), yamlLines(localYaml), yamlLines(remoteYaml)] as const;
    settleUpdated(...lines);
    const yamlMerged = diff3Lines(...lines, simpleKeyTouching);
    if (yamlMerged === null) return { ok: false };
    mergedYaml = yamlMerged.join("\n");
  }

  // The same body on both sides (a live session ends that way) needs no diff, whatever its size.
  const body = localNote.content === remoteNote.content
    ? splitLines(localNote.content)
    : diff3Lines(splitLines(baseNote.content), splitLines(localNote.content), splitLines(remoteNote.content));
  if (body === null) return { ok: false };

  const envelope: NoteEnvelope = {
    bom: localTemplate.bom,
    eol: localTemplate.eol,
    finalNewline: localTemplate.finalNewline,
    ...(localYaml === null && remoteYaml !== null
      ? { blankLinesAfterFrontmatter: remoteTemplate.blankLinesAfterFrontmatter }
      : localTemplate.blankLinesAfterFrontmatter !== undefined
        ? { blankLinesAfterFrontmatter: localTemplate.blankLinesAfterFrontmatter }
        : {}),
  };
  const text = writeNoteLike(envelope, mergedYaml, body.join("\n"));
  return { ok: true, bytes: encoder.encode(text) };
}
