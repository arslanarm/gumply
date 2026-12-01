import { describe, expect, it } from "vitest";
import {
  GALLERY_GAP,
  GALLERY_TILE_MAX_HEIGHT,
  GALLERY_TILE_MIN_HEIGHT,
  galleryColumnCount,
  masonryColumns,
  masonryPlacement,
} from "../src/lib/masonry.js";

const options = { width: 900, gap: GALLERY_GAP, minHeight: GALLERY_TILE_MIN_HEIGHT, maxHeight: GALLERY_TILE_MAX_HEIGHT };
const item = (width: number, height: number) => ({ width, height });

describe("gallery masonry (shared by the Gallery view and the gallery block)", () => {
  it("uses 2–5 columns at the view's breakpoints", () => {
    expect(galleryColumnCount(320)).toBe(2);
    expect(galleryColumnCount(479)).toBe(2);
    expect(galleryColumnCount(480)).toBe(3);
    expect(galleryColumnCount(859)).toBe(3);
    expect(galleryColumnCount(860)).toBe(4);
    expect(galleryColumnCount(1279)).toBe(4);
    expect(galleryColumnCount(1280)).toBe(5);
  });

  it("puts each tile in the shortest column, keeping document order within a column", () => {
    const columns = masonryColumns([item(100, 100), item(100, 300), item(100, 200), item(100, 50)], 3, options);
    expect(columns.map((column) => column.map((tile) => tile.index))).toEqual([[0, 3], [1], [2]]);
    // Within a column the tiles stay in document order.
    for (const column of columns) expect(column.map((tile) => tile.index)).toEqual([...column.map((tile) => tile.index)].sort((a, b) => a - b));
  });

  it("never moves an earlier tile's placement when more arrive", () => {
    const items = Array.from({ length: 12 }, (_, index) => item(100, 100 + (index % 4) * 60));
    const spot = (columns: ReturnType<typeof masonryColumns<ReturnType<typeof item>>>) =>
      [...masonryPlacement(columns)].map(([index, place]) => [index, place, columns[place.column]![place.row]!.height]);
    const before = spot(masonryColumns(items, 3, options));
    const after = spot(masonryColumns([...items, item(100, 400)], 3, options));
    expect(after.filter(([index]) => (index as number) < items.length)).toEqual(before);
  });

  it("clamps tile heights and falls back to 4:3 until an image reports its size", () => {
    const tall = masonryColumns([item(100, 5000)], 2, options)[0]![0]!;
    const tiny = masonryColumns([item(100, 1)], 2, options)[0]![0]!;
    expect(tall.height).toBe(GALLERY_TILE_MAX_HEIGHT);
    expect(tiny.height).toBe(GALLERY_TILE_MIN_HEIGHT);
    const unknown = masonryColumns([{ width: null, height: null }], 2, options)[0]![0]!;
    // Column width for 900 px and 2 columns, times the 0.75 fallback ratio.
    expect(unknown.height).toBeCloseTo((900 - GALLERY_GAP) / 2 * 0.75, 5);
  });

  it("places each item for column-aware Up/Down", () => {
    const columns = masonryColumns([item(100, 100), item(100, 200), item(100, 100)], 2, options);
    const placement = masonryPlacement(columns);
    expect(placement.get(0)).toEqual({ column: 0, row: 0 });
    expect(placement.get(2)).toEqual({ column: 0, row: 1 });
    expect(placement.get(1)).toEqual({ column: 1, row: 0 });
  });
});
