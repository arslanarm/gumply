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
  /** Character offsets into the block's plain text. */
  from: number;
  to: number;
  /** The marked text as it was, for remapping or clamping after an edit. */
  text?: string;
}

export interface PageInkStroke {
  id: string;
  /** A palette colour (`"1"`–`"6"`), a hex colour, or absent for the default ink. */
  color?: string;
  width: number;
  range?: PageInkRange;
  /** Absolute points in the page's content space. */
  points: Array<[number, number]>;
}

export interface PageInkDocument {
  version: number;
  strokes: PageInkStroke[];
}

export const emptyPageInk = (): PageInkDocument => ({ version: PAGE_INK_VERSION, strokes: [] });

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validPoint(value: unknown): value is [number, number] {
  return Array.isArray(value) && value.length >= 2 && isFiniteNumber(value[0]) && isFiniteNumber(value[1]);
}

function parseRange(value: unknown): PageInkRange | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (!isFiniteNumber(raw.from) || !isFiniteNumber(raw.to)) return undefined;
  const from = Math.max(0, Math.floor(raw.from));
  const to = Math.max(from, Math.floor(raw.to));
  return {
    ...(typeof raw.blockId === "string" ? { blockId: raw.blockId } : {}),
    from,
    to,
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
  };
}

function parseStroke(value: unknown): PageInkStroke | null {
  if (!value || typeof value !== "object") return null;
  const { range: rawRange, points: rawPoints, color: rawColor, id, width, ...rest } = value as Record<string, unknown>;
  if (typeof id !== "string" || id === "" || !isFiniteNumber(width) || width <= 0) return null;
  if (!Array.isArray(rawPoints)) return null;
  const points = rawPoints.filter(validPoint).map(([x, y]) => [x, y] as [number, number]);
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
    version: PAGE_INK_VERSION,
    strokes,
  } as PageInkDocument;
}

/** Stable pretty JSON, the same shape on every platform. */
export function serializePageInk(ink: PageInkDocument): string {
  return `${JSON.stringify(ink, null, 2)}\n`;
}

/** The sidecar's byte budget (a page's ink is kept small; large boards stay boards). */
export const MAX_PAGE_INK_BYTES = 2 * 1024 * 1024;
