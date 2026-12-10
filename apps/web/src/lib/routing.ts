/**
 * Hash routing for the MVP: one page at a time, no router dependency.
 *
 * Format: `#/projects/gumply` (segments URL-encoded individually so nested
 * ids stay readable). `#/` means "no page open".
 */
import { isValidPageId, type PageId } from "@gumply/core";

export function pageHash(id: PageId, options: { image?: string } = {}): string {
  const encoded = id
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const image = options.image ? `?image=${encodeURIComponent(options.image)}` : "";
  return `#/${encoded}${image}`;
}

export function pageIdFromHash(hash: string): PageId | null {
  if (!hash.startsWith("#/")) return null;

  // A gallery click opens a page with `?image=<vault path>` (#6iqdzmnp); the
  // page id is everything before the query.
  const raw = hash.slice(2).split("?")[0] ?? "";
  if (raw.length === 0) return null;

  let id: string;
  try {
    id = raw
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
  } catch {
    return null;
  }

  return isValidPageId(id) ? id : null;
}

/**
 * The image gallery (#6iqdzmnp) lives at `#gallery`, like `#graph`: no slash
 * after `#`, so no page id can collide with it.
 */
export const GALLERY_HASH = "#gallery";

/** The gallery's filters, kept in the hash so the view is linkable (#6iqdzmnp). */
export interface GalleryRoute {
  q: string;
  folder: string;
  tag: string;
  sort: "page" | "file";
}

export const EMPTY_GALLERY_ROUTE: GalleryRoute = { q: "", folder: "", tag: "", sort: "page" };

export function isGalleryHash(hash: string): boolean {
  return hash === GALLERY_HASH || hash.startsWith(`${GALLERY_HASH}?`);
}

export function galleryRouteFromHash(hash: string): GalleryRoute {
  if (!isGalleryHash(hash)) return EMPTY_GALLERY_ROUTE;
  const query = hash.slice(GALLERY_HASH.length + 1);
  const params = new URLSearchParams(query);
  const sort = params.get("sort") === "file" ? "file" : "page";
  return {
    q: params.get("q") ?? "",
    folder: params.get("folder") ?? "",
    tag: params.get("tag") ?? "",
    sort,
  };
}

/** `#gallery`, with only the filters that are set. */
export function galleryHash(route: Partial<GalleryRoute>): string {
  const params = new URLSearchParams();
  if (route.q) params.set("q", route.q);
  if (route.folder) params.set("folder", route.folder);
  if (route.tag) params.set("tag", route.tag);
  if (route.sort === "file") params.set("sort", "file");
  const suffix = params.toString();
  return suffix ? `${GALLERY_HASH}?${suffix}` : GALLERY_HASH;
}

/** The image a page was opened at (`#/<id>?image=<vault path>`), or null. */
export function imageFromHash(hash: string): string | null {
  if (!hash.startsWith("#/")) return null;
  const query = hash.slice(2).split("?")[1];
  if (!query) return null;
  const value = new URLSearchParams(query).get("image");
  return value && value.length > 0 ? value : null;
}

/**
 * The graph view lives at `#graph` (no slash) so it can never collide with a
 * page id — `#/graph` would be the page named "Graph".
 */
export const GRAPH_HASH = "#graph";

export function isGraphHash(hash: string): boolean {
  return hash === GRAPH_HASH;
}

/**
 * The trash (#ppag3ugh): `#trash` is the list; `#trash/<trashId>` shows a
 * trashed page read-only, and `#trash/<trashId>/<page id>` one of its
 * sub-pages. Like `#graph`, no slash after `#`, so no page id can collide.
 */
export const TRASH_HASH = "#trash";

export interface TrashRoute {
  /** null = the trash list. */
  trashId: string | null;
  /** A sub-page of the entry (null = its top page). */
  id: PageId | null;
}

export function trashHash(trashId?: string, id?: PageId | null): string {
  if (!trashId) return TRASH_HASH;
  return `${TRASH_HASH}/${encodeURIComponent(trashId)}${id ? pageHash(id).slice(1) : ""}`;
}

export function trashRouteFromHash(hash: string): TrashRoute | null {
  if (hash === TRASH_HASH) return { trashId: null, id: null };
  if (!hash.startsWith(`${TRASH_HASH}/`)) return null;
  const rest = hash.slice(TRASH_HASH.length + 1);
  const slash = rest.indexOf("/");
  const trashId = slash === -1 ? rest : rest.slice(0, slash);
  if (!/^[A-Za-z0-9-]+$/.test(trashId)) return null;
  if (slash === -1) return { trashId, id: null };
  const id = pageIdFromHash(`#${rest.slice(slash)}`);
  return id ? { trashId, id } : null;
}

/**
 * D43 (spec/sync-conflicts §4.2): the Conflicts list lives at `#conflicts`
 * (no slash, like `#graph` and `#trash`, so no page id can collide).
 */
export const CONFLICTS_HASH = "#conflicts";

export function isConflictsHash(hash: string): boolean {
  return hash === CONFLICTS_HASH;
}

/** B8: the OIDC redirect path (static hosting falls back to index.html). */
export const AUTH_CALLBACK_PATH = "/auth/callback";

export function isAuthCallbackPath(pathname = window.location.pathname): boolean {
  return pathname === AUTH_CALLBACK_PATH || pathname === `${AUTH_CALLBACK_PATH}/`;
}
