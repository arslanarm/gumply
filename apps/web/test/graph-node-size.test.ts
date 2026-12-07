import { describe, expect, it } from "vitest";
import { hitRadiusPx } from "../src/graph/graph-interaction";
import { DOT_SHRINK_ZOOM, EMOJI_MIN_PX, MIN_DOT_PX, OUTLINE_MIN_PX, drawnRadius, hasOutline, showsIcon } from "../src/graph/node-size";

/**
 * #t38fvsrw: dots keep their on-screen size at every ordinary zoom, and shrink
 * with the zoom only when a spread graph is fitted far out, down to a floor.
 */
describe("drawn dot size (#t38fvsrw)", () => {
  it("unchanged at and above the threshold", () => {
    for (const k of [DOT_SHRINK_ZOOM, 0.8, 1, 2, 8]) expect(drawnRadius(8, k)).toBe(8);
  });

  it("below it, shrinks in proportion to the zoom, so dot size and spacing keep their ratio", () => {
    expect(drawnRadius(8, DOT_SHRINK_ZOOM / 2)).toBeCloseTo(4, 12);
    // Two dots 30 graph units apart: their on-screen gap over the dot's diameter stays the same below the threshold.
    const ratio = (k: number) => (30 * k) / (2 * drawnRadius(8, k));
    expect(ratio(DOT_SHRINK_ZOOM * 0.5)).toBeCloseTo(ratio(DOT_SHRINK_ZOOM * 0.8), 12);
  });

  it("never below the floor (every page stays visible), and a dot already that small is left alone", () => {
    expect(drawnRadius(8, 0.01)).toBe(MIN_DOT_PX);
    expect(drawnRadius(8, 0)).toBe(MIN_DOT_PX);
    expect(drawnRadius(1.5, 0.05)).toBe(1.5);
  });

  it("an icon (emoji) shows while it's at least 4 px; smaller, the page is a plain dot", () => {
    expect(EMOJI_MIN_PX).toBe(4);
    // An icon node of radius 10 at an ordinary zoom: its icon.
    expect(showsIcon(drawnRadius(10, 1))).toBe(true);
    // Just at the cutoff, still the icon; below it, a dot.
    expect(showsIcon(EMOJI_MIN_PX)).toBe(true);
    expect(showsIcon(drawnRadius(10, DOT_SHRINK_ZOOM * 0.3))).toBe(false);
    expect(showsIcon(MIN_DOT_PX)).toBe(false);
  });

  it("a dot under 3 px has no outline; at ordinary zooms every dot keeps it", () => {
    expect(OUTLINE_MIN_PX).toBe(3);
    expect(hasOutline(drawnRadius(4, 1))).toBe(true);
    expect(hasOutline(OUTLINE_MIN_PX)).toBe(true);
    expect(hasOutline(drawnRadius(8, DOT_SHRINK_ZOOM * 0.3))).toBe(false);
    expect(hasOutline(MIN_DOT_PX)).toBe(false);
  });

  it("a shrunk dot is still easy to hit (the hit area has its own minimum)", () => {
    expect(hitRadiusPx(drawnRadius(8, 0.05))).toBeGreaterThanOrEqual(hitRadiusPx(MIN_DOT_PX));
    expect(hitRadiusPx(MIN_DOT_PX)).toBeGreaterThan(MIN_DOT_PX);
  });
});
