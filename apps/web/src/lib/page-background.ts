/**
 * #6vgk9krn: how a page background is drawn. Gradients are a **soft wash**:
 * both stops are composited at one low alpha over `--surface-page`, so every
 * text, link, callout and code surface keeps the contrast it has today. The
 * cap lives here as `PAGE_WASH_ALPHA` (the owner chose the soft wash; a vivid
 * mode would change this one value and add a content card).
 */
import type { PageBackground, PageBackgroundGradient } from "@gumply/core";

/** The most any background gradient stop may tint the page surface. */
export const PAGE_WASH_ALPHA = 0.12;

const PRESET_STOPS: Record<PageBackgroundGradient, readonly [string, string]> = {
  sunrise: ["--color-orange-rgb", "--color-pink-rgb"],
  ocean: ["--color-blue-rgb", "--color-cyan-rgb"],
  forest: ["--color-green-rgb", "--color-cyan-rgb"],
  dusk: ["--color-purple-rgb", "--color-blue-rgb"],
  peach: ["--color-yellow-rgb", "--color-orange-rgb"],
  slate: ["--mono-rgb-100", "--color-blue-rgb"],
  aurora: ["--color-green-rgb", "--color-purple-rgb"],
  meadow: ["--color-green-rgb", "--color-yellow-rgb"],
};

const HEX = /^#([0-9a-f]{6})$/i;

function channel(hex: string, at: number): number {
  return Number.parseInt(hex.slice(at, at + 2), 16);
}

/** A custom hex stop as `rgba(r, g, b, alpha)`. */
function rgbaStop(stop: string, alpha: number): string {
  const match = HEX.exec(stop);
  // The core parser only stores #rrggbb; a fallback keeps a corrupt value harmless.
  if (!match) return `rgba(0, 0, 0, ${alpha})`;
  const hex = match[1]!;
  return `rgba(${channel(hex, 0)}, ${channel(hex, 2)}, ${channel(hex, 4)}, ${alpha})`;
}

/** The CSS gradient for a preset or custom background (a colour uses the tint path). */
export function backgroundWash(background: PageBackground): string | undefined {
  if (background.kind === "color") return undefined;
  if (background.kind === "preset") {
    const [from, to] = PRESET_STOPS[background.name];
    return `linear-gradient(120deg, rgba(var(${from}), ${PAGE_WASH_ALPHA}), rgba(var(${to}), ${PAGE_WASH_ALPHA}))`;
  }
  const stops = background.stops.map((stop) => rgbaStop(stop, PAGE_WASH_ALPHA));
  return `linear-gradient(${background.angle}deg, ${stops.join(", ")})`;
}

/** `has-page-tint` for a palette colour, `has-page-wash` for a gradient. */
export function backgroundClass(background: PageBackground | null): string {
  if (!background) return "";
  return background.kind === "color" ? " has-page-tint" : " has-page-wash";
}
