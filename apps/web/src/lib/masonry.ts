/**
 * The gallery's masonry (plan/gallery, plan/image-blocks): shortest-column
 * placement shared by the Gallery view and the in-page gallery block.
 *
 * Stable by design: putting each tile in the shortest column up to now means a
 * prefix's placement never moves when more tiles arrive (CSS columns would
 * re-balance the whole wall). Tiles keep the document's order within a column,
 * so a drag maps to one insertion index.
 */

export interface MasonrySize {
  width?: number | null;
  height?: number | null;
}

export interface MasonryTile<I> {
  item: I;
  index: number;
  /** The tile's height in pixels, from its aspect ratio, clamped. */
  height: number;
}

export interface MasonryOptions {
  /** The grid's content width in pixels, 0 while unmeasured. */
  width: number;
  /** Gap between columns and rows. */
  gap: number;
  minHeight: number;
  maxHeight: number;
  /** Used while a tile has no natural size (the server's image info or the file). */
  fallbackRatio?: number;
}

export const GALLERY_GAP = 12;
export const GALLERY_TILE_MIN_HEIGHT = 80;
export const GALLERY_TILE_MAX_HEIGHT = 640;
export const GALLERY_MIN_COLUMN_WIDTH = 120;
export const GALLERY_FALLBACK_RATIO = 0.75;

/** The Gallery view's column breakpoints: 2–5 columns by width. */
export function galleryColumnCount(width: number): number {
  return width < 480 ? 2 : width < 860 ? 3 : width < 1280 ? 4 : 5;
}

/** A column's width after the gaps; 220 while the grid is unmeasured. */
export function masonryColumnWidth(width: number, count: number, gap: number): number {
  if (width <= 0) return 220;
  return Math.max(GALLERY_MIN_COLUMN_WIDTH, (width - gap * (count - 1)) / count);
}

/** The tile height for an item's aspect ratio, clamped to the wall's bounds. */
export function masonryTileHeight(item: MasonrySize, columnWidth: number, options: Pick<MasonryOptions, "minHeight" | "maxHeight" | "fallbackRatio">): number {
  const ratio = item.width && item.height && item.width > 0 ? item.height / item.width : (options.fallbackRatio ?? GALLERY_FALLBACK_RATIO);
  return Math.min(options.maxHeight, Math.max(options.minHeight, columnWidth * ratio));
}

/** Tiles in columns, shortest column first, in document order within a column. */
export function masonryColumns<I extends MasonrySize>(items: readonly I[], count: number, options: MasonryOptions): Array<Array<MasonryTile<I>>> {
  const columns = Math.max(1, count);
  const result = Array.from({ length: columns }, () => [] as Array<MasonryTile<I>>);
  const heights = new Array<number>(columns).fill(0);
  const columnWidth = masonryColumnWidth(options.width, columns, options.gap);
  items.forEach((item, index) => {
    const height = masonryTileHeight(item, columnWidth, options);
    let target = 0;
    for (let column = 1; column < columns; column += 1) {
      if (heights[column]! < heights[target]!) target = column;
    }
    result[target]!.push({ item, index, height });
    heights[target]! += height + options.gap;
  });
  return result;
}

/** Where each item sits, so Up/Down can move within its visual column. */
export function masonryPlacement<I>(columns: ReadonlyArray<ReadonlyArray<MasonryTile<I>>>): Map<number, { column: number; row: number }> {
  const map = new Map<number, { column: number; row: number }>();
  columns.forEach((column, columnIndex) => column.forEach(({ index }, row) => map.set(index, { column: columnIndex, row })));
  return map;
}
