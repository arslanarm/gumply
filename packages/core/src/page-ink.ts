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

export interface PageInkStroke {
  id: string;
  /** A palette colour (`"1"`–`"6"`), a hex colour, or absent for the default ink. */
  color?: string;
  width: number;
  range?: PageInkRange;
  /** Absolute points in the page's content space; an optional pressure keeps the board pen's look. */
  points: PageInkPoint[];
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

function parseStroke(value: unknown): PageInkStroke | null {
  if (!value || typeof value !== "object") return null;
  const { range: rawRange, points: rawPoints, color: rawColor, id, width, ...rest } = value as Record<string, unknown>;
  if (typeof id !== "string" || id === "" || !isFiniteNumber(width) || width <= 0) return null;
  if (!Array.isArray(rawPoints)) return null;
  const points = rawPoints.filter(validPoint).map(([x, y, pressure]) =>
    isFiniteNumber(pressure) ? ([x, y, pressure] as PageInkPoint) : ([x, y] as PageInkPoint),
  );
  if (points.length === 0) return null;
  const range = parseRange(rawRange);
  return {
    ...rest,
    id,
    width,
    points,
    ...(typeof rawColor === "string" && rawColor !== "" ? { color: rawColor } : {}),
    ...(range ? { range } : {}),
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
