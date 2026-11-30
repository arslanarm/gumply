/**
 * The image gallery's ranking (#6iqdzmnp, spec/api v1.37).
 *
 * Pure: the server gathers, for each page, the vault images it embeds or uses
 * as its cover (already resolved by the Obsidian rule), and this module turns
 * those page → image lists into one tile per image, with filters, sort orders
 * and a cursor. Keeping it here makes the gallery's rules testable without a
 * vault or a file system.
 */
import { foldAccents } from "./search-fold.js";
import type { GalleryItem, GalleryPage, GalleryResponse, GallerySort } from "./types.js";

/** How many using pages a tile carries; `pageCount` has the total. */
export const GALLERY_PAGE_LIMIT = 20;
/** Default `limit` of one `/api/gallery` page. */
export const GALLERY_LIMIT = 60;
/** The largest `limit` a request may ask for. */
export const GALLERY_LIMIT_MAX = 200;

/** One page's contribution: the images it uses, as vault paths. */
export interface GallerySourcePage {
  id: string;
  title: string;
  updated: string;
  /** Frontmatter and inline tags, for the tag filter. */
  tags?: readonly string[];
}

/** An image and the page that uses it (one entry per page, before de-duplication). */
export interface GallerySource {
  path: string;
  pages: readonly GallerySourcePage[];
  /** From the file header; omitted when unknown. */
  width?: number | null;
  height?: number | null;
  /** The file's last modification, ISO. */
  fileModified?: string | null;
}

export interface GalleryQuery {
  /**
   * The gallery's version (`<version>.<offset>`). A cursor from another version
   * restarts at the top, since filters, sorts or a vault change move the order.
   */
  cursor?: string;
  limit?: number;
  q?: string;
  /** A vault folder path; matches pages in it and below it. */
  folder?: string;
  /** A tag, with or without a leading `#`. */
  tag?: string;
  sort?: GallerySort;
  /** The version to check `cursor` against; omitted: a bare offset cursor is accepted. */
  version?: string;
}

interface Entry {
  path: string;
  pages: Map<string, GallerySourcePage>;
  width: number | null;
  height: number | null;
  fileModified: string | null;
}

const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const newerPage = (a: GallerySourcePage, b: GallerySourcePage): number =>
  b.updated.localeCompare(a.updated) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);

const normalizeFolder = (folder: string | undefined): string =>
  (folder ?? "").trim().replace(/^\/+|\/+$/g, "");

const normalizeTag = (tag: string | undefined): string => (tag ?? "").trim().replace(/^#/, "").toLowerCase();

/** De-duplicate page → image entries into one entry per vault path. */
function group(sources: Iterable<GallerySource>): Entry[] {
  const byPath = new Map<string, Entry>();
  for (const source of sources) {
    let entry = byPath.get(source.path);
    if (!entry) {
      entry = { path: source.path, pages: new Map(), width: null, height: null, fileModified: null };
      byPath.set(source.path, entry);
    }
    if (entry.width === null && typeof source.width === "number" && source.width > 0) entry.width = source.width;
    if (entry.height === null && typeof source.height === "number" && source.height > 0) entry.height = source.height;
    if (entry.fileModified === null && source.fileModified) entry.fileModified = source.fileModified;
    for (const page of source.pages) entry.pages.set(page.id, page);
  }
  return [...byPath.values()];
}

function matches(entry: Entry, pages: GallerySourcePage[], query: GalleryQuery): boolean {
  const folder = normalizeFolder(query.folder);
  if (folder) {
    const inside = (id: string) => id === folder || id.startsWith(`${folder}/`);
    if (!pages.some((page) => inside(page.id))) return false;
  }
  const tag = normalizeTag(query.tag);
  if (tag && !pages.some((page) => (page.tags ?? []).some((name) => name.toLowerCase() === tag))) return false;
  const needle = foldAccents((query.q ?? "").trim());
  if (needle) {
    const inFile = foldAccents(fileName(entry.path)).includes(needle);
    const inPage = pages.some((page) => foldAccents(page.title).includes(needle));
    if (!inFile && !inPage) return false;
  }
  return true;
}

/** Newest page among the using pages (the list is sorted newest first). */
const newestPage = (pages: GallerySourcePage[]): string => pages[0]?.updated ?? "";

function compare(sort: GallerySort, a: { entry: Entry; pages: GallerySourcePage[] }, b: { entry: Entry; pages: GallerySourcePage[] }): number {
  const pageOrder = newestPage(b.pages).localeCompare(newestPage(a.pages));
  const fileOrder = (b.entry.fileModified ?? "").localeCompare(a.entry.fileModified ?? "");
  if (sort === "file") return fileOrder || pageOrder || a.entry.path.localeCompare(b.entry.path);
  return pageOrder || fileOrder || a.entry.path.localeCompare(b.entry.path);
}

function toItem(entry: Entry, pages: GallerySourcePage[]): GalleryItem {
  const shown: GalleryPage[] = pages.slice(0, GALLERY_PAGE_LIMIT).map((page) => ({
    id: page.id,
    title: page.title,
    updated: page.updated,
  }));
  return {
    path: entry.path,
    width: entry.width,
    height: entry.height,
    pages: shown,
    pageCount: pages.length,
    fileModified: entry.fileModified,
  };
}

function pageLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return GALLERY_LIMIT;
  return Math.min(Math.floor(limit), GALLERY_LIMIT_MAX);
}

/**
 * The offset a cursor points at. `"<version>.<offset>"` whose version no longer
 * matches restarts at the top; a bare offset stays valid for callers without a
 * version (unit tests, older clients).
 */
function offsetOf(cursor: string | undefined, version: string | undefined): number {
  if (!cursor) return 0;
  const dot = cursor.lastIndexOf(".");
  if (dot > 0 && /^[0-9]+$/.test(cursor.slice(dot + 1))) {
    if (version !== undefined && cursor.slice(0, dot) !== version) return 0;
    return Number(cursor.slice(dot + 1));
  }
  if (!/^[0-9]+$/.test(cursor)) return 0;
  return Number(cursor);
}

/**
 * The full ranking: one tile per image, filtered and sorted. A page that embeds
 * the same image twice still adds the image once; pages are de-duplicated by id.
 * The server memoises this by version and filters, then pages it with
 * `pageGallery`.
 */
export function rankGallery(sources: Iterable<GallerySource>, query: GalleryQuery = {}): GalleryItem[] {
  const ranked: Array<{ entry: Entry; pages: GallerySourcePage[] }> = [];
  for (const entry of group(sources)) {
    const pages = [...entry.pages.values()].sort(newerPage);
    if (pages.length === 0 || !matches(entry, pages, query)) continue;
    ranked.push({ entry, pages });
  }
  const sort: GallerySort = query.sort === "file" ? "file" : "page";
  ranked.sort((a, b) => compare(sort, a, b));
  return ranked.map(({ entry, pages }) => toItem(entry, pages));
}

/** One cursor page of an already-ranked list. */
export function pageGallery(ranked: readonly GalleryItem[], query: GalleryQuery = {}): GalleryResponse {
  const limit = pageLimit(query.limit);
  const offset = Math.min(offsetOf(query.cursor, query.version), ranked.length);
  const slice = ranked.slice(offset, offset + limit);
  const nextOffset = offset + limit < ranked.length ? String(offset + limit) : undefined;
  const next = nextOffset === undefined ? undefined : query.version === undefined ? nextOffset : `${query.version}.${nextOffset}`;
  return {
    items: slice,
    ...(next ? { nextCursor: next } : {}),
    total: ranked.length,
  };
}

/**
 * Build the gallery ranking (one tile per image, filtered and sorted), then one
 * cursor page of it.
 */
export function queryGallery(sources: Iterable<GallerySource>, query: GalleryQuery = {}): GalleryResponse {
  return pageGallery(rankGallery(sources, query), query);
}
