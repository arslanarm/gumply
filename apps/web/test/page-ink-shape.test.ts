import { describe, expect, it } from "vitest";
import { pageInkShapeOutline, type PageInkStroke } from "@gumply/core";
import { shapeHit, shapePoints } from "../src/components/page-ink-shape.js";

const rect = { x: 10, y: 20, width: 100, height: 60 };
const stroke = (overrides: Partial<PageInkStroke> = {}): PageInkStroke => ({
  id: "s",
  width: 4,
  points: pageInkShapeOutline("rect", rect),
  ...overrides,
});

describe("page shape geometry", () => {
  it("moves the points by the anchor delta", () => {
    expect(shapePoints([[1, 2], [3.333, 4]], 10, -2)).toBe("11,0 13.33,2");
  });

  it("hits the outline but not the empty middle", () => {
    expect(shapeHit(stroke(), 10, 20)).toBe(true);
    expect(shapeHit(stroke(), 60, 50)).toBe(false);
  });

  it("hits the filled middle when fill is on", () => {
    expect(shapeHit(stroke({ kind: "shape", shape: "rect", rect, fill: true }), 60, 50)).toBe(true);
  });

  it("does not close a line's last segment", () => {
    const line = stroke({ kind: "shape", shape: "line", rect, points: pageInkShapeOutline("line", rect) });
    expect(shapeHit(line, 10, 20)).toBe(true);
    expect(shapeHit(line, 110, 80)).toBe(true);
    expect(shapeHit(line, 10, 80)).toBe(false);
  });
});
