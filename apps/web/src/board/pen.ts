/**
 * Remembered Pen tool choices (spec/whiteboard §3, Pen): the colour and width
 * of the next strokes, kept per browser so they survive a reload.
 */
import { isPresetColor } from "@gumply/core";
import type { MessageKey } from "../i18n/index.js";

export const PEN_KEY = "gumply:board-pen";

/** The three widths the picker offers. */
export const PEN_WIDTHS = [2, 4, 8] as const;
export type PenWidth = (typeof PEN_WIDTHS)[number];

export const DEFAULT_PEN_WIDTH: PenWidth = 4;

export const PEN_WIDTH_KEYS: Record<PenWidth, MessageKey> = {
  2: "board.pen.thin",
  4: "board.pen.medium",
  8: "board.pen.thick",
};

/** How many custom colours the toolbar remembers. */
export const MAX_RECENT_PEN_COLORS = 6;

export interface PenPref {
  /** A JSON Canvas preset colour (`"1"`–`"6"`) or a lowercase hex (`#rrggbb`); absent means the default ink. */
  color?: string;
  width: PenWidth;
  /** The last custom colours, newest first, at most {@link MAX_RECENT_PEN_COLORS}. */
  recent: string[];
}

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** A custom colour as lowercase `#rrggbb` (a `#rgb` shorthand is expanded), or null. */
export function normalizePenHex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!HEX.test(trimmed)) return null;
  const digits = trimmed.slice(1);
  const full = digits.length === 3 ? [...digits].map((digit) => digit + digit).join("") : digits;
  return `#${full}`.toLowerCase();
}

/** A stored pen colour: a preset, a lowercase hex, or undefined for the default ink. */
export function penColor(value: unknown): string | undefined {
  if (isPresetColor(value)) return value;
  return normalizePenHex(value) ?? undefined;
}

/** A stored recent list: valid hexes only, deduped, newest first, at most six. */
export function recentPenColors(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const colors: string[] = [];
  for (const item of value) {
    const hex = normalizePenHex(item);
    if (hex && !colors.includes(hex)) colors.push(hex);
    if (colors.length === MAX_RECENT_PEN_COLORS) break;
  }
  return colors;
}

/** Push a new custom colour to the front (deduped, capped at six). */
export function addRecentPenColor(recent: readonly string[] | undefined, color: unknown): string[] {
  const hex = normalizePenHex(color);
  const colors = recentPenColors(recent);
  if (!hex) return colors;
  return [hex, ...colors.filter((item) => item !== hex)].slice(0, MAX_RECENT_PEN_COLORS);
}

interface ReadStorage {
  getItem(key: string): string | null;
}

interface WriteStorage {
  setItem(key: string, value: string): void;
}

function isPenWidth(value: unknown): value is PenWidth {
  return PEN_WIDTHS.some((width) => width === value);
}

/** Read a stored preference, falling back to the default width on anything odd. */
export function parsePenPref(raw: string | null): PenPref {
  if (!raw) return { width: DEFAULT_PEN_WIDTH, recent: [] };
  try {
    const value = JSON.parse(raw) as { color?: unknown; width?: unknown; recent?: unknown };
    const color = penColor(value.color);
    return {
      ...(color === undefined ? {} : { color }),
      width: isPenWidth(value.width) ? value.width : DEFAULT_PEN_WIDTH,
      recent: recentPenColors(value.recent),
    };
  } catch {
    return { width: DEFAULT_PEN_WIDTH, recent: [] };
  }
}

export function serializePenPref(pref: PenPref): string {
  return JSON.stringify({ color: pref.color, width: pref.width, recent: pref.recent });
}

export function loadPenPref(storage: ReadStorage): PenPref {
  try {
    return parsePenPref(storage.getItem(PEN_KEY));
  } catch {
    return { width: DEFAULT_PEN_WIDTH, recent: [] };
  }
}

export function savePenPref(storage: WriteStorage, pref: PenPref): void {
  try {
    storage.setItem(PEN_KEY, serializePenPref(pref));
  } catch {
    // Storage full or disabled: the choice just isn't remembered.
  }
}
