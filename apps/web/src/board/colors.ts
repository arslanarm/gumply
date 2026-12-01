/**
 * JSON Canvas colours → CSS. Presets `"1"`–`"6"` map to theme variables
 * (`--board-c1`… in board.css, tuned for light and dark); hex colours are used
 * as they are, with soft fills mixed against the page surface.
 */
import { isPresetColor } from "@gumply/core";
import type { CSSProperties } from "react";
import { t } from "../i18n/index.js";

export interface PaletteEntry {
  value: string | undefined;
  /** In the interface language (read at render time). */
  readonly label: string;
}

/** The palette offered in the UI: default plus Obsidian's six presets. */
export const PALETTE: readonly PaletteEntry[] = [
  { value: undefined, get label() { return t("board.colors.default"); } },
  { value: "1", get label() { return t("board.colors.red"); } },
  { value: "2", get label() { return t("board.colors.orange"); } },
  { value: "3", get label() { return t("board.colors.yellow"); } },
  { value: "4", get label() { return t("board.colors.green"); } },
  { value: "5", get label() { return t("board.colors.cyan"); } },
  { value: "6", get label() { return t("board.colors.purple"); } },
];

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Whether a colour is a custom hex (as opposed to a preset or the default ink). */
export function isHexColor(color: unknown): color is string {
  return typeof color === "string" && HEX.test(color);
}

function hexChannels(color: string): [number, number, number] | null {
  const digits = color.slice(1);
  const full = digits.length === 3 ? [...digits].map((digit) => digit + digit).join("") : digits;
  if (full.length !== 6 || !/^[0-9a-f]{6}$/i.test(full)) return null;
  return [0, 2, 4].map((at) => Number.parseInt(full.slice(at, at + 2), 16)) as [number, number, number];
}

function linear(channel: number): number {
  const value = channel / 255;
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of a hex colour, or null for anything else. */
export function hexLuminance(color: unknown): number | null {
  if (!isHexColor(color)) return null;
  const channels = hexChannels(color);
  if (!channels) return null;
  const [r, g, b] = channels.map(linear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * #yydg5ysh: a custom hex is drawn as chosen, so only an extreme one needs a
 * display halo: "dark" on the dark theme, "light" on the light theme (WCAG
 * luminance under 0.15 / over 0.85). Mid-tones get none, so a light custom
 * colour is not outlined in the light theme.
 */
export function inkHexTone(color: unknown): "dark" | "light" | null {
  const luminance = hexLuminance(color);
  if (luminance === null) return null;
  if (luminance < 0.15) return "dark";
  if (luminance > 0.85) return "light";
  return null;
}

/** The class suffix a custom ink colour needs, if any. */
export function inkHexClass(color: unknown): string {
  const tone = inkHexTone(color);
  return tone ? ` ink-${tone}-hex` : "";
}

/** The solid colour (lines, borders, ink) for a node/edge colour. */
export function solidColor(color: unknown): string | undefined {
  if (isPresetColor(color)) return `var(--board-c${color})`;
  if (typeof color === "string" && HEX.test(color)) return color;
  return undefined;
}

/**
 * CSS variables for a node: `--node-color` (solid), `--node-text` (text in
 * that colour; a deeper shade for presets on light), `--node-fill` (soft
 * background) and `--node-sticky` (sticky-note paper).
 */
export function colorStyle(color: unknown): CSSProperties {
  if (isPresetColor(color)) {
    return {
      "--node-color": `var(--board-c${color})`,
      "--node-text": `var(--board-c${color}-text)`,
      "--node-fill": `var(--board-c${color}-fill)`,
      "--node-sticky": `var(--board-c${color}-sticky)`,
    } as CSSProperties;
  }
  if (typeof color === "string" && HEX.test(color)) {
    return {
      "--node-color": color,
      "--node-fill": `color-mix(in srgb, ${color} 16%, var(--board-surface))`,
      "--node-sticky": `color-mix(in srgb, ${color} 34%, var(--board-surface))`,
    } as CSSProperties;
  }
  return {};
}
