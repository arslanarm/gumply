import { describe, expect, it } from "vitest";
import {
  emptyPageInk,
  PAGE_SHAPE_KINDS,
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
    expect(ink.strokes[0]?.points).toHaveLength(10);
  });

  it("drops a shape with an unknown kind or a bad rect", () => {
    expect(parsePageInk({ strokes: [{ id: "s", width: 4, kind: "shape", shape: "octagon", rect, points: [[0, 0]] }] }).strokes).toEqual([]);
    expect(parsePageInk({ strokes: [{ id: "s", width: 4, kind: "shape", shape: "star", rect: { x: 0, y: 0, width: 0, height: 4 }, points: [[0, 0]] }] }).strokes).toEqual([]);
  });

  it("lays out each shape's real outline for older builds", () => {
    const counts = Object.fromEntries(PAGE_SHAPE_KINDS.map((shape) => [shape, pageInkShapeOutline(shape, rect).length]));
    expect(counts).toEqual({ rect: 4, ellipse: 32, diamond: 4, triangle: 3, star: 10, line: 2, arrow: 7 });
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
