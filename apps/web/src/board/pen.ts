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

export interface PenPref {
  /** A JSON Canvas preset colour (`"1"`–`"6"`); absent means the default ink. */
  color?: string;
  width: PenWidth;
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
  if (!raw) return { width: DEFAULT_PEN_WIDTH };
  try {
    const value = JSON.parse(raw) as { color?: unknown; width?: unknown };
    return {
      color: isPresetColor(value.color) ? value.color : undefined,
      width: isPenWidth(value.width) ? value.width : DEFAULT_PEN_WIDTH,
    };
  } catch {
    return { width: DEFAULT_PEN_WIDTH };
  }
}

export function serializePenPref(pref: PenPref): string {
  return JSON.stringify({ color: pref.color, width: pref.width });
}

export function loadPenPref(storage: ReadStorage): PenPref {
  try {
    return parsePenPref(storage.getItem(PEN_KEY));
  } catch {
    return { width: DEFAULT_PEN_WIDTH };
  }
}

export function savePenPref(storage: WriteStorage, pref: PenPref): void {
  try {
    storage.setItem(PEN_KEY, serializePenPref(pref));
  } catch {
    // Storage full or disabled: the choice just isn't remembered.
  }
}
