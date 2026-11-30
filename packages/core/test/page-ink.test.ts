import { describe, expect, it } from "vitest";
import {
  emptyPageInk,
  PAGE_SHAPE_KINDS,
  pageInkArrowOutline,
  pageInkLineOutline,
  pageInkOutlineBounds,
  pageInkShapeOutline,
  PAGE_INK_VERSION,
  parsePageInk,
  serializePageInk,
  type PageInkDocument,
} from "../src/page-ink";

describe("page ink document", () => {
  it("starts empty", () => {
    expect(emptyPageInk()).toEqual({ version: PAGE_INK_VERSION, strokes: [] });
  });

  it("keeps a valid stroke and its anchoring range", () => {
    const ink = parsePageInk({
      version: 1,
      strokes: [
        {
          id: "s1",
          color: "1",
          width: 4,
          range: { blockId: "b1", from: 2, to: 8.9, text: "marked" },
          points: [
            [1, 2],
            [3, 4],
          ],
        },
      ],
    });
    expect(ink.strokes).toEqual([
      {
        id: "s1",
        color: "1",
        width: 4,
        range: { blockId: "b1", from: 2, to: 8, text: "marked" },
        points: [
          [1, 2],
          [3, 4],
        ],
      },
    ]);
  });

  it("keeps a block anchor with no offsets, and drops an empty range", () => {
    const ink = parsePageInk({
      strokes: [
        {
          id: "s",
          width: 4,
          points: [[0, 0]],
          range: { blockIndex: 2, blockText: "Second", anchorX: 12.5, anchorY: 40, charX: 3.5, charY: 40 },
        },
      ],
    });
    expect(ink.strokes[0]?.range).toEqual({ blockIndex: 2, blockText: "Second", anchorX: 12.5, anchorY: 40, charX: 3.5, charY: 40 });
    const none = parsePageInk({ strokes: [{ id: "s", width: 4, points: [[0, 0]], range: {} }] });
    expect(none.strokes[0]?.range).toBeUndefined();
  });

  it("keeps an optional pressure on a point", () => {
    const ink = parsePageInk({ strokes: [{ id: "s", width: 4, points: [[1, 2, 0.7], [3, 4]] }] });
    expect(ink.strokes[0]?.points).toEqual([[1, 2, 0.7], [3, 4]]);
  });

  it("drops bad strokes and bad points, and never throws", () => {
    const ink = parsePageInk({
      strokes: [
        { id: "", width: 4, points: [[0, 0]] },
        { id: "no-width", points: [[0, 0]] },
        { id: "no-points", width: 4, points: [] },
        { id: "bad-points", width: 4, points: [["x", 0], [1]] },
        { id: "ok", width: 2, points: [[1, 2], ["bad", 5], [3, 4, 9]] },
      ],
    });
    expect(ink.strokes.map((stroke) => stroke.id)).toEqual(["ok"]);
    expect(ink.strokes[0]?.points).toEqual([
      [1, 2],
      [3, 4, 9],
    ]);
    expect(parsePageInk(null)).toEqual(emptyPageInk());
    expect(parsePageInk("nope")).toEqual(emptyPageInk());
  });

  it("keeps unknown top-level and stroke keys, and round-trips", () => {
    const ink: PageInkDocument = parsePageInk({
      version: 99,
      future: true,
      strokes: [{ id: "s", width: 4, points: [[0, 0]], futureStroke: "kept" }],
    });
    // A newer file's version is kept so a save can refuse to overwrite it.
    expect(ink.version).toBe(99);
    expect(ink.future).toBe(true);
    expect((ink.strokes[0] as unknown as Record<string, unknown>).futureStroke).toBe("kept");
    expect(parsePageInk(JSON.parse(serializePageInk(ink)))).toEqual(ink);
  });

  it("serializes a stroke on one line, so the byte budget bounds the file", () => {
    const text = serializePageInk({
      version: 1,
      strokes: [{ id: "s", width: 4, points: [[1.5, 2.5], [3.25, 4.75]] }],
    });
    expect(text).toContain('{"id":"s","width":4,"points":[[1.5,2.5],[3.25,4.75]]}');
    expect(text.split("\n").filter((line) => line.trim() !== "")).toHaveLength(3);
  });
});

describe("page ink shapes", () => {
  const rect = { x: 10, y: 20, width: 100, height: 60 };

  it("keeps a shape stroke and its outline points", () => {
    const points = pageInkShapeOutline("star", rect);
    const ink = parsePageInk({
      strokes: [{ id: "s", width: 4, kind: "shape", shape: "star", rect, fill: true, points }],
    });
    expect(ink.strokes[0]).toMatchObject({ kind: "shape", shape: "star", rect, fill: true });
    expect(ink.strokes[0]?.points).toHaveLength(11);
  });

  it("keeps an unknown shape name verbatim as a drawable stroke", () => {
    const ink = parsePageInk({ strokes: [{ id: "s", width: 4, kind: "shape", shape: "octagon", rect, fill: true, points: [[0, 0]] }] });
    expect(ink.strokes[0]).toMatchObject({ kind: "shape", shape: "octagon", rect, fill: true, points: [[0, 0]] });
  });

  it("keeps a fallback stroke's rect and fill verbatim", () => {
    const oddRect = { x: 1, y: 2, width: 0, height: 0 };
    const ink = parsePageInk({
      strokes: [{ id: "s", width: 4, kind: "shape", shape: "octagon", rect: oddRect, fill: "yes", points: [[0, 0]] }],
    });
    expect(ink.strokes[0]).toMatchObject({ rect: oddRect, fill: "yes" });
  });

  it("lays out each shape's real outline for older builds, closing closed shapes", () => {
    const counts = Object.fromEntries(PAGE_SHAPE_KINDS.map((shape) => [shape, pageInkShapeOutline(shape, rect).length]));
    expect(counts).toEqual({ rect: 5, ellipse: 33, diamond: 5, triangle: 4, star: 11, line: 2, arrow: 8 });
    for (const shape of PAGE_SHAPE_KINDS) {
      const points = pageInkShapeOutline(shape, rect);
      const first = points[0];
      const last = points[points.length - 1];
      if (shape === "line") expect(last).not.toEqual(first);
      else expect(last).toEqual(first);
    }
    for (const shape of PAGE_SHAPE_KINDS) {
      for (const [x, y] of pageInkShapeOutline(shape, rect)) {
        expect(x).toBeGreaterThanOrEqual(rect.x - 0.001);
        expect(x).toBeLessThanOrEqual(rect.x + rect.width + 0.001);
        expect(y).toBeGreaterThanOrEqual(rect.y - 0.001);
        expect(y).toBeLessThanOrEqual(rect.y + rect.height + 0.001);
      }
    }
  });
});

describe("line and arrow use the drag's two ends", () => {
  it("an up-right line keeps its direction and round-trips a flat rect", () => {
    const points = pageInkLineOutline([10, 80], [110, 20]);
    expect(points).toEqual([[10, 80], [110, 20]]);
    const rect = pageInkOutlineBounds(points);
    expect(rect).toEqual({ x: 10, y: 20, width: 100, height: 60 });
    const ink = parsePageInk({ strokes: [{ id: "l", width: 4, kind: "shape", shape: "line", rect, points }] });
    expect(ink.strokes[0]).toMatchObject({ kind: "shape", shape: "line", rect, points });
  });

  it("a horizontal line has zero height and still parses", () => {
    const points = pageInkLineOutline([0, 20], [50, 20]);
    const rect = pageInkOutlineBounds(points);
    expect(rect).toEqual({ x: 0, y: 20, width: 50, height: 0 });
    expect(parsePageInk({ strokes: [{ id: "l", width: 4, kind: "shape", shape: "line", rect, points }] }).strokes).toHaveLength(1);
  });

  it("an arrow follows the start→end vector", () => {
    const points = pageInkArrowOutline([100, 100], [20, 40], 4);
    // The tip is the drag's end, and it is the point furthest along start→end.
    expect(points).toContainEqual([20, 40]);
    const ux = (20 - 100) / 100;
    const uy = (40 - 100) / 100;
    const along = points.map(([x, y]) => (x - 100) * ux + (y - 100) * uy);
    expect(Math.max(...along)).toBeCloseTo(100, 5);
  });
});
