/**
 * #kzkvfbg7: another device's properties for a page this device holds in a live session. The
 * room holds the text and no properties, so only the properties are merged here, one top-level key
 * at a time (base, this file, the server's version):
 * - a key only the server changed (added, changed or removed) is taken;
 * - a key only this file changed is kept;
 * - both changed it differently: this file's value stays, and it's counted as a conflict (nothing is
 *   lost: the other value is in History);
 * - `updated:` changed on both sides takes the later one (§7.3).
 *
 * The result is this file with only its properties block replaced: its text, line endings and BOM
 * stay byte for byte. Not ok when any side isn't UTF-8 or its properties can't be read as one block
 * of distinct top-level keys; the caller then leaves the properties as they are.
 */
import { matchKeyLine } from "@gumply/core";

const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const encoder = new TextEncoder();

export type PropertiesMerge = { ok: true; bytes: Uint8Array; conflicts: number } | { ok: false };

interface Split {
  bom: string;
  eol: string;
  /** Lines of the properties block (without the fences); null when the file has none. */
  yaml: string[] | null;
  /** Everything after the closing fence's line, or the whole text after the BOM. */
  rest: string;
}

const FENCE = /^---[ \t]*$/;

function split(text: string): Split | null {
  const bom = text.startsWith("﻿") ? "﻿" : "";
  const body = text.slice(bom.length);
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body.split("\n");
  if (!FENCE.test((lines[0] ?? "").replace(/\r$/, ""))) return { bom, eol, yaml: null, rest: body };
  const end = lines.findIndex((line, index) => index > 0 && FENCE.test(line.replace(/\r$/, "")));
  if (end === -1) return null;
  return { bom, eol, yaml: lines.slice(1, end).map((line) => line.replace(/\r$/, "")), rest: lines.slice(end + 1).join("\n") };
}

/** The block's keys in order, each with its lines (the key line, then its indented or list lines). */
function keys(yaml: string[] | null): Map<string, string> | null {
  const blocks = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of yaml ?? []) {
    const continues = line.trim() === "" || line.trimStart().startsWith("#") || /^[ \t]/.test(line) || /^-([ \t]|$)/.test(line);
    if (continues) {
      // Text before the first key can't be placed with one.
      if (!current) return null;
      current.push(line);
      continue;
    }
    const match = matchKeyLine(line);
    if (!match || blocks.has(match.key)) return null;
    current = [line];
    blocks.set(match.key, current);
  }
  return new Map([...blocks].map(([key, lines]) => [key, lines.join("\n")]));
}

/** `updated:` with a date, or a date and time with its zone; null when it can't be compared. */
function updatedTime(block: string): { day: string; time: number; dateOnly: boolean } | null {
  const match = /^updated:[ \t]*(["']?)((\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?)\1[ \t]*$/.exec(block);
  if (!match) return null;
  const time = Date.parse(match[2]!);
  return Number.isNaN(time) ? null : { day: match[3]!, time, dateOnly: match[2] === match[3] };
}

function later(local: string, remote: string): string | null {
  const l = updatedTime(local);
  const r = updatedTime(remote);
  if (!l || !r) return null;
  if (l.dateOnly === r.dateOnly) return r.time > l.time ? remote : local;
  if (l.day === r.day) return null;
  return r.day > l.day ? remote : local;
}

export function mergeProperties(base: Uint8Array, local: Uint8Array, remote: Uint8Array): PropertiesMerge {
  let texts: [string, string, string];
  try {
    texts = [decoder.decode(base), decoder.decode(local), decoder.decode(remote)];
  } catch {
    return { ok: false };
  }
  const [b, l, r] = texts.map(split);
  if (!b || !l || !r) return { ok: false };
  const [bk, lk, rk] = [keys(b.yaml), keys(l.yaml), keys(r.yaml)];
  if (!bk || !lk || !rk) return { ok: false };

  let conflicts = 0;
  const merged: string[] = [];
  const decide = (key: string): string | undefined => {
    const [was, mine, theirs] = [bk.get(key), lk.get(key), rk.get(key)];
    if (mine === theirs || theirs === was) return mine;
    if (mine === was) return theirs;
    if (key === "updated" && mine !== undefined && theirs !== undefined) {
      const winner = later(mine, theirs);
      if (winner !== null) return winner;
    }
    conflicts += 1;
    return mine;
  };
  // This file's keys in its order, then the keys only the server has, in the server's order.
  for (const key of new Set([...lk.keys(), ...rk.keys()])) {
    const block = decide(key);
    if (block !== undefined) merged.push(block);
  }

  const eol = l.eol;
  const block = merged.join("\n").split("\n").join(eol);
  let rest = l.rest;
  if (l.yaml === null) rest = `${eol}${rest}`;
  const text = merged.length === 0
    ? (l.yaml === null ? l.rest : l.rest.replace(/^(\r?\n)+/, ""))
    : `---${eol}${block}${eol}---${eol}${rest}`;
  return { ok: true, bytes: encoder.encode(`${l.bom}${text}`), conflicts };
}
