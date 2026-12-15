/**
 * #5vjgzpbb: a read member's device that saved a live page before the fix holds the synced page
 * with only its own `updated:` time stamp. Is `local` exactly `base` but for that stamp?
 *
 * Decided by the frontmatter's structure, never by searching the text: both files open with the
 * same frontmatter fences `parseFrontmatter` reads, every line is byte for byte the same (the body,
 * the fences, each line's ending, a BOM) except one line, and that line is the `updated` key on
 * both sides, as the frontmatter parser reads it. The parsed frontmatter without `updated` is then
 * the same too. Anything else (no frontmatter, another key, a body byte, an ending) is a change.
 */
import { parseFrontmatter } from "@gumply/core";

const FENCE = /^---\s*$/;
// `ignoreBOM`: a BOM stays in the text, so a file that gained or lost one differs.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The file's lines, each with its own ending, or null if it isn't UTF-8. */
function linesOf(bytes: Uint8Array): string[] | null {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return null;
  }
  return text.split(/(?<=\n)/);
}

/** The index of the frontmatter's closing fence, or -1 when there is no frontmatter block. */
function closingFence(lines: readonly string[]): number {
  // A BOM before the opening fence is part of the first line's bytes, compared like any other.
  const bare = (line: string) => line.replace(/^﻿/, "").replace(/\r?\n$/, "");
  if (lines.length === 0 || !FENCE.test(bare(lines[0]!))) return -1;
  for (let i = 1; i < lines.length; i += 1) if (FENCE.test(bare(lines[i]!))) return i;
  return -1;
}

/** The keys a single frontmatter line holds, as the parser reads it. */
function keysOf(line: string): string[] {
  return Object.keys(parseFrontmatter(`---\n${line.replace(/\r?\n$/, "")}\n---\n`).frontmatter);
}

function withoutUpdated(file: Uint8Array): string {
  const { updated: _updated, ...rest } = parseFrontmatter(decoder.decode(file)).frontmatter;
  return JSON.stringify(rest);
}

export function onlyUpdatedStampDiffers(base: Uint8Array, local: Uint8Array): boolean {
  const before = linesOf(base);
  const after = linesOf(local);
  if (!before || !after || before.length !== after.length) return false;
  const end = closingFence(before);
  if (end < 0 || closingFence(after) !== end) return false;
  let differing = -1;
  for (let i = 0; i < before.length; i += 1) {
    if (before[i] === after[i]) continue;
    if (differing >= 0 || i === 0 || i >= end) return false;
    differing = i;
  }
  if (differing < 0) return false;
  const was = before[differing]!;
  const now = after[differing]!;
  // The same line ending on the stamp's line too.
  if (was.endsWith("\r\n") !== now.endsWith("\r\n") || was.endsWith("\n") !== now.endsWith("\n")) return false;
  const one = (keys: string[]) => keys.length === 1 && keys[0] === "updated";
  if (!one(keysOf(was)) || !one(keysOf(now))) return false;
  return withoutUpdated(base) === withoutUpdated(local);
}
