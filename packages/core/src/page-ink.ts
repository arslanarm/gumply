/**
 * Ink drawn over a note page (#u5biwz4b, plan/page-ink). It lives in a sidecar
 * file so the note stays plain Markdown (D2/D37), and it is never written into
 * the `.md` file.
 *
 * A stroke is a list of absolute points in the page's content space. Later
 * steps add `range` anchors (block + character offsets) so a stroke can stay on
 * the words it marks when the text reflows; this module already keeps that
 * field so older files stay readable.
 */

export const PAGE_INK_VERSION = 1;

/** Where on the page's text a stroke belongs (filled by the anchoring steps). */
export interface PageInkRange {
  /** The editor block's id. */
  blockId?: string;
  /** The top-level block's index in the note's document (step 3). */
  blockIndex?: number;
  /** The block's plain text at draw time, used to re-find it after an edit. */
  blockText?: string;
  /** The block's top-left in the ink layer when the stroke was drawn (step 3). */
  anchorX?: number;
  anchorY?: number;
  /** The first marked character's line-box origin at draw time (step 4). */
  charX?: number;
  charY?: number;
  /** Character offsets into the block's plain text (step 4). */
  from?: number;
  to?: number;
  /** The marked text as it was, for remapping or clamping after an edit. */
  text?: string;
}

/** A point in the page's content space; the optional third value is pen pressure. */
export type PageInkPoint = [number, number] | [number, number, number];

export const PAGE_SHAPE_KINDS = ["rect", "ellipse", "diamond", "triangle", "star", "line", "arrow"] as const;
export type PageShapeKind = (typeof PAGE_SHAPE_KINDS)[number];

export interface PageInkRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PageInkStroke {
  id: string;
  /** A palette colour (`"1"`–`"6"`), a hex colour, or absent for the default ink. */
  color?: string;
  width: number;
  range?: PageInkRange;
  /** Absent or `"ink"` for the pen; `"shape"` for a dragged shape. Kept verbatim when unknown. */
  kind?: string;
  /** A known page shape, or a future name kept verbatim and drawn from `points`. */
  shape?: string;
  rect?: PageInkRect;
  /** Fill a shape with its colour at low opacity (never lines). */
  fill?: boolean;
  /** Absolute points in the page's content space; an optional pressure keeps the board pen's look. */
  points: PageInkPoint[];
}

const isShapeKind = (value: unknown): value is PageShapeKind =>
  typeof value === "string" && (PAGE_SHAPE_KINDS as readonly string[]).includes(value);

/**
 * The real outline of a page shape, as a polyline in absolute content
 * coordinates. Older Gumply versions render these points directly, so they see
 * the star/arrow/etc. rather than its bounding box.
 */
const closeOutline = (points: PageInkPoint[]): PageInkPoint[] => {
  const first = points[0];
  return first ? [...points, first] : points;
};

export function pageInkShapeOutline(shape: PageShapeKind, rect: PageInkRect): PageInkPoint[] {
  const { x, y, width, height } = rect;
  const point = (px: number, py: number): PageInkPoint => [x + px, y + py];
  switch (shape) {
    case "rect":
      return closeOutline([point(0, 0), point(width, 0), point(width, height), point(0, height)]);
    case "ellipse": {
      const points: PageInkPoint[] = [];
      for (let index = 0; index < 32; index += 1) {
        const angle = (Math.PI * 2 * index) / 32;
        points.push(point(width / 2 + (width / 2) * Math.cos(angle), height / 2 + (height / 2) * Math.sin(angle)));
      }
      return closeOutline(points);
    }
    case "diamond":
      return closeOutline([point(width / 2, 0), point(width, height / 2), point(width / 2, height), point(0, height / 2)]);
    case "triangle":
      return closeOutline([point(width / 2, 0), point(width, height), point(0, height)]);
    case "star": {
      const points: PageInkPoint[] = [];
      for (let index = 0; index < 10; index += 1) {
        const angle = -Math.PI / 2 + (Math.PI / 5) * index;
        const radius = index % 2 === 0 ? 1 : 0.45;
        points.push(point(width / 2 + (width / 2) * radius * Math.cos(angle), height / 2 + (height / 2) * radius * Math.sin(angle)));
      }
      return closeOutline(points);
    }
    // Box-only fallback for older callers/tests: drawing uses pageInkLineOutline
    // and pageInkArrowOutline, which follow the drag's two ends, not the box.
    case "line":
      return [point(0, 0), point(width, height)];
    case "arrow":
      return closeOutline([
        point(0, height * 0.32),
        point(width * 0.6, height * 0.32),
        point(width * 0.6, 0),
        point(width, height / 2),
        point(width * 0.6, height),
        point(width * 0.6, height * 0.68),
        point(0, height * 0.68),
      ]);
  }
}

/** A straight line between the drag's two ends. */
export function pageInkLineOutline(start: PageInkPoint, end: PageInkPoint): PageInkPoint[] {
  return [start, end];
}

/** An arrow from `start` to `end`; the points are closed and follow that vector. */
export function pageInkArrowOutline(start: PageInkPoint, end: PageInkPoint, width = 4): PageInkPoint[] {
  const [x1, y1] = start;
  const [x2, y2] = end;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  if (length === 0) return [start, end, start];
  const ux = dx / length;
  const uy = dy / length;
  const px = -uy;
  const py = ux;
  const head = Math.min(length * 0.9, Math.max(10, length * 0.35));
  const headHalf = Math.max(7, Math.min(head * 0.7, length * 0.45));
  const shaftHalf = Math.max(2, Math.min(headHalf * 0.38, width * 1.5));
  const neck = Math.max(0, length - head);
  const at = (along: number, side: number): PageInkPoint => [
    x1 + ux * along + px * side,
    y1 + uy * along + py * side,
  ];
  return closeOutline([
    at(0, shaftHalf),
    at(neck, shaftHalf),
    at(neck, headHalf),
    end,
    at(neck, -headHalf),
    at(neck, -shaftHalf),
    at(0, -shaftHalf),
  ]);
}

/** The bounds of an outline, for a saved `rect` (a flat line may have zero width or height). */
export function pageInkOutlineBounds(points: readonly PageInkPoint[]): PageInkRect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export interface PageInkDocument {
  version: number;
  strokes: PageInkStroke[];
}

export const emptyPageInk = (): PageInkDocument => ({ version: PAGE_INK_VERSION, strokes: [] });

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validPoint(value: unknown): value is PageInkPoint {
  return Array.isArray(value) && value.length >= 2 && isFiniteNumber(value[0]) && isFiniteNumber(value[1]);
}

function parseRange(value: unknown): PageInkRange | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const blockIndex = isFiniteNumber(raw.blockIndex) ? Math.max(0, Math.floor(raw.blockIndex)) : undefined;
  const offsets = isFiniteNumber(raw.from) && isFiniteNumber(raw.to);
  // A range needs at least a block anchor or character offsets.
  if (blockIndex === undefined && !offsets) return undefined;
  const from = offsets ? Math.max(0, Math.floor(raw.from as number)) : undefined;
  const to = from === undefined ? undefined : Math.max(from, Math.floor(raw.to as number));
  return {
    ...(typeof raw.blockId === "string" ? { blockId: raw.blockId } : {}),
    ...(blockIndex !== undefined ? { blockIndex } : {}),
    ...(typeof raw.blockText === "string" ? { blockText: raw.blockText.slice(0, 200) } : {}),
    ...(isFiniteNumber(raw.anchorX) ? { anchorX: raw.anchorX } : {}),
    ...(isFiniteNumber(raw.anchorY) ? { anchorY: raw.anchorY } : {}),
    ...(isFiniteNumber(raw.charX) ? { charX: raw.charX } : {}),
    ...(isFiniteNumber(raw.charY) ? { charY: raw.charY } : {}),
    ...(from !== undefined && to !== undefined ? { from, to } : {}),
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
  };
}

function parseRect(value: unknown): PageInkRect | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (![raw.x, raw.y, raw.width, raw.height].every(isFiniteNumber)) return undefined;
  if ((raw.width as number) < 0 || (raw.height as number) < 0) return undefined;
  if ((raw.width as number) === 0 && (raw.height as number) === 0) return undefined;
  return { x: raw.x as number, y: raw.y as number, width: raw.width as number, height: raw.height as number };
}

function parseStroke(value: unknown): PageInkStroke | null {
  if (!value || typeof value !== "object") return null;
  const {
    range: rawRange,
    points: rawPoints,
    color: rawColor,
    kind: rawKind,
    shape: rawShape,
    rect: rawRect,
    fill: rawFill,
    id,
    width,
    ...rest
  } = value as Record<string, unknown>;
  if (typeof id !== "string" || id === "" || !isFiniteNumber(width) || width <= 0) return null;
  if (!Array.isArray(rawPoints)) return null;
  const points = rawPoints.filter(validPoint).map(([x, y, pressure]) =>
    isFiniteNumber(pressure) ? ([x, y, pressure] as PageInkPoint) : ([x, y] as PageInkPoint),
  );
  if (points.length === 0) return null;
  const range = parseRange(rawRange);
  const rect = parseRect(rawRect);
  const shape = isShapeKind(rawShape) ? rawShape : undefined;
  const closed = shape !== "line" && shape !== "arrow";
  const validShape = rawKind === "shape" && shape !== undefined && rect !== undefined && (!closed || (rect.width > 0 && rect.height > 0));
  return {
    ...rest,
    id,
    width,
    points,
    ...(typeof rawColor === "string" && rawColor !== "" ? { color: rawColor } : {}),
    ...(range ? { range } : {}),
    ...(validShape && rect && shape
      ? { kind: "shape" as const, shape, rect, ...(rawFill === true ? { fill: true } : {}) }
      : {
          // Unknown or future values stay verbatim; the points still draw a stroke.
          ...(rawKind !== undefined ? { kind: rawKind as string } : {}),
          ...(rawShape !== undefined ? { shape: rawShape as string } : {}),
          ...(rawRect !== undefined ? { rect: rawRect as PageInkRect } : {}),
          ...(rawFill !== undefined ? { fill: rawFill as boolean } : {}),
        }),
  } as PageInkStroke;
}

/**
 * Read a sidecar document tolerantly: bad strokes are dropped, an unknown
 * top-level key is kept, and anything unreadable becomes "no ink". Never throws.
 */
export function parsePageInk(value: unknown): PageInkDocument {
  if (!value || typeof value !== "object") return emptyPageInk();
  const raw = value as Record<string, unknown>;
  const strokes = Array.isArray(raw.strokes)
    ? raw.strokes.map(parseStroke).filter((stroke): stroke is PageInkStroke => stroke !== null)
    : [];
  return {
    ...raw,
    // A newer file's version is kept, so a save can refuse to overwrite it.
    version: isFiniteNumber(raw.version) && raw.version > 0 ? raw.version : PAGE_INK_VERSION,
    strokes,
  } as PageInkDocument;
}

/**
 * Stable JSON with one stroke per line: the numbers inside a stroke stay
 * compact, so the byte budget bounds the actual file (not a compact copy).
 */
export function serializePageInk(ink: PageInkDocument): string {
  const { strokes, ...rest } = ink;
  const head = JSON.stringify(rest);
  const body = strokes.length === 0 ? "[]" : `[\n${strokes.map((stroke) => JSON.stringify(stroke)).join(",\n")}\n]`;
  return `${head.slice(0, -1)}${head.trim() === "{}" ? "" : ","}"strokes":${body}}\n`;
}

/** The sidecar's byte budget (a page's ink is kept small; large boards stay boards). */
export const MAX_PAGE_INK_BYTES = 2 * 1024 * 1024;
