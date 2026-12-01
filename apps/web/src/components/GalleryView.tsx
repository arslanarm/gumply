/**
 * The image gallery (#6iqdzmnp, spec/api v1.37): a Pinterest-like wall of every
 * image used by a page's embeds or its cover. One tile per vault image; a click
 * opens the page, scrolled to that image, and a second action opens the image.
 *
 * The grid renders images themselves (no server-side resizing, @lead's ruling),
 * lazily: only tiles near the viewport load and decode, and the browser skips
 * layout/paint of far-off tiles through `content-visibility`. More pages load
 * as the end of the grid comes into view.
 *
 * Filters (search, folder, tag, sort) live in the hash (`#gallery?q=…`), so the
 * view is linkable and survives a reload. Live updates ride the existing page
 * poll: a changed page or file set refetches silently, keeping the scroll.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { GALLERY_LIMIT_MAX, type GalleryItem, type PageId, type PageMeta } from "@gumply/core";
import { api, fileUrl, onGalleryChanged } from "../api/client.js";
import { errorMessage } from "../lib/errors.js";
import {
  EMPTY_GALLERY_ROUTE,
  galleryHash,
  galleryRouteFromHash,
  isGalleryHash,
  type GalleryRoute,
} from "../lib/routing.js";
import { useT } from "../i18n/index.js";
import { Icon } from "./Icon.js";
import "./gallery.css";

const PAGE_SIZE = 60;
const SEARCH_DEBOUNCE_MS = 250;
const LIVE_DEBOUNCE_MS = 300;
const COLUMN_GAP = 12;
const TILE_MAX_HEIGHT = 640;
const TILE_MIN_HEIGHT = 80;

export interface GalleryViewProps {
  /** Every page meta, for the folder and tag filter options. */
  pages: readonly PageMeta[];
  /** Open the page at the image (`?image=`), so the editor can scroll to it. */
  onOpenPage: (id: PageId, image: string) => void;
  /** Open the image in the viewer; `order` is the current filtered tile order. */
  onOpenImage: (path: string, order: readonly GalleryItem[]) => void;
}

const hasFilters = (route: GalleryRoute): boolean => Boolean(route.q || route.folder || route.tag);

/** Folder paths offered by the picker: every folder page and every parent prefix. */
function folderOptions(pages: readonly PageMeta[]): string[] {
  const set = new Set<string>();
  for (const page of pages) {
    if (page.conflictOf) continue;
    const parts = page.id.split("/");
    for (let index = 1; index < parts.length; index += 1) set.add(parts.slice(0, index).join("/"));
    if (page.kind === "folder" && page.id) set.add(page.id);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

function tagOptions(pages: readonly PageMeta[]): string[] {
  const set = new Set<string>();
  for (const page of pages) {
    if (page.conflictOf) continue;
    for (const tag of page.tags) set.add(tag);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function GalleryView({ pages, onOpenPage, onOpenImage }: GalleryViewProps) {
  const t = useT();
  const [route, setRoute] = useState<GalleryRoute>(() =>
    isGalleryHash(window.location.hash) ? galleryRouteFromHash(window.location.hash) : EMPTY_GALLERY_ROUTE,
  );
  const [searchText, setSearchText] = useState(route.q);
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [focusIndex, setFocusIndex] = useState(0);
  const [gallerySignal, setGallerySignal] = useState(0);
  const [gridWidth, setGridWidth] = useState(0);
  const requestRef = useRef(0);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<HTMLElement | null>(null);
  const tileRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const routeRef = useRef(route);
  routeRef.current = route;
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const folders = useMemo(() => folderOptions(pages), [pages]);
  const tags = useMemo(() => tagOptions(pages), [pages]);

  // The wall's width drives the column count (2–5); the observer keeps it in
  // step with a resized window or a hidden/shown sidebar.
  const columnCount = gridWidth < 480 ? 2 : gridWidth < 860 ? 3 : gridWidth < 1280 ? 4 : 5;
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const update = () => {
      // The grid's content width, without the section's padding: the estimate
      // must match the tiles' real width, or a loaded image shifts the column.
      const style = window.getComputedStyle(view);
      const padding = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
      setGridWidth(Math.max(0, view.clientWidth - padding));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(view);
    return () => observer.disconnect();
  }, []);

  const load = useCallback(async (target: GalleryRoute, from: string | undefined, mode: "reset" | "append" | "silent") => {
    const token = requestRef.current + 1;
    requestRef.current = token;
    if (mode === "reset") {
      setLoading(true);
      setError(null);
      setMoreError(null);
    } else if (mode === "append") {
      setLoadingMore(true);
      setMoreError(null);
    }
    try {
      if (mode === "silent") {
        // Keep what the user has already scrolled to: fetch as many tiles as
        // are on screen now, so the live refresh neither jumps nor drops them.
        const targetCount = Math.max(itemsRef.current.length, PAGE_SIZE);
        const collected: GalleryItem[] = [];
        const seen = new Set<string>();
        let next: string | undefined;
        let resultTotal = 0;
        do {
          const limit = Math.min(GALLERY_LIMIT_MAX, Math.max(1, targetCount - collected.length));
          const page = await api.gallery({ ...target, cursor: next, limit });
          if (requestRef.current !== token) return;
          let added = 0;
          for (const item of page.items) {
            if (seen.has(item.path)) continue;
            seen.add(item.path);
            collected.push(item);
            added += 1;
          }
          resultTotal = page.total;
          next = page.nextCursor;
          // A version bump restarted the cursor: stop once a page adds nothing.
          if (added === 0) break;
        } while (next !== undefined && collected.length < targetCount);
        setItems(collected);
        setCursor(next);
        setTotal(resultTotal);
        setMoreError(null);
        return;
      }
      const page = await api.gallery({ ...target, cursor: from, limit: PAGE_SIZE });
      if (requestRef.current !== token) return;
      if (mode === "append") {
        const current = itemsRef.current;
        const seen = new Set(current.map((item) => item.path));
        const fresh = page.items.filter((item) => !seen.has(item.path));
        if (fresh.length !== page.items.length) {
          // The vault moved under the cursor (a version bump restarted it at
          // the top). Refetch what we already show from the top, quietly,
          // instead of collapsing the wall to one page.
          void load(target, undefined, "silent");
          return;
        }
        setItems([...current, ...fresh]);
      } else {
        setItems(page.items);
      }
      setCursor(page.nextCursor);
      setTotal(page.total);
      if (mode === "reset") setError(null);
    } catch (failure) {
      if (requestRef.current !== token) return;
      if (mode === "append") setMoreError(errorMessage(failure));
      else if (mode === "reset") setError(errorMessage(failure));
      // A silent live refresh keeps the tiles it already has.
    } finally {
      if (requestRef.current === token) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, []);

  // The filters are the request: a new route is a fresh first page.
  useEffect(() => {
    void load(route, undefined, "reset");
  }, [route, load]);

  useEffect(
    () => () => {
      requestRef.current += 1;
    },
    [],
  );

  // Keep the URL in step with the filters, without adding history entries.
  const applyRoute = useCallback((patch: Partial<GalleryRoute>) => {
    const next = { ...routeRef.current, ...patch };
    const hash = galleryHash(next);
    setRoute(next);
    if (window.location.hash !== hash) window.history.replaceState(null, "", hash);
  }, []);

  // Back/forward or a hand-edited hash while the gallery is open.
  useEffect(() => {
    const onHashChange = () => {
      if (!isGalleryHash(window.location.hash)) return;
      const next = galleryRouteFromHash(window.location.hash);
      setRoute((current) => (galleryHash(current) === galleryHash(next) ? current : next));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  // The search box debounces into the route; a route change from elsewhere fills it.
  useEffect(() => {
    setSearchText(route.q);
  }, [route.q]);
  useEffect(() => {
    if (searchText === route.q) return;
    const timer = window.setTimeout(() => applyRoute({ q: searchText }), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchText, route.q, applyRoute]);

  // Live updates: the page poll carries `X-Gumply-Gallery`; when it moves (a
  // page edit, an image added or removed), refetch quietly, keeping the scroll.
  const firstLive = useRef(true);
  useEffect(() => onGalleryChanged(() => setGallerySignal((value) => value + 1)), []);
  useEffect(() => {
    if (firstLive.current) {
      firstLive.current = false;
      return;
    }
    const timer = window.setTimeout(() => void load(routeRef.current, undefined, "silent"), LIVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [gallerySignal, load]);

  // Load the next page when the end of the grid comes near.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || cursor === undefined || loading || loadingMore || moreError !== null) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void load(routeRef.current, cursor, "append");
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [cursor, loading, loadingMore, moreError, load, items.length]);

  const clearFilters = () => {
    setSearchText("");
    applyRoute({ q: "", folder: "", tag: "" });
  };

  // Shortest-column placement: a stable, even masonry. Putting each tile in
  // column order with CSS columns re-balanced every column on each appended
  // page (tiles above the viewport jumped); a prefix's placement never moves.
  const layout = useMemo(() => {
    const count = Math.max(1, columnCount);
    const columns = Array.from({ length: count }, () => [] as Array<{ item: GalleryItem; index: number; height: number }>);
    const heights = new Array<number>(count).fill(0);
    const columnWidth = gridWidth > 0 ? Math.max(120, (gridWidth - COLUMN_GAP * (count - 1)) / count) : 220;
    items.forEach((item, index) => {
      const ratio = item.width && item.height && item.width > 0 ? item.height / item.width : 0.75;
      const height = Math.min(TILE_MAX_HEIGHT, Math.max(TILE_MIN_HEIGHT, columnWidth * ratio));
      let target = 0;
      for (let column = 1; column < count; column += 1) {
        if (heights[column]! < heights[target]!) target = column;
      }
      columns[target]!.push({ item, index, height });
      heights[target]! += height + COLUMN_GAP;
    });
    return columns;
  }, [items, columnCount, gridWidth]);

  // Where each item sits, so Up/Down can move within its column.
  const placement = useMemo(() => {
    const map = new Map<number, { column: number; row: number }>();
    layout.forEach((column, columnIndex) => column.forEach(({ index }, row) => map.set(index, { column: columnIndex, row })));
    return map;
  }, [layout]);

  // Arrow keys, Home/End and `o` move the roving focus between tiles. Left and
  // Right follow the item order; Up and Down stay in the same visual column.
  const activeIndex = items.length === 0 ? 0 : Math.min(focusIndex, items.length - 1);
  const focusTile = (index: number) => {
    setFocusIndex(index);
    tileRefs.current[index]?.focus();
  };
  const onTileKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = items.length - 1;
    let next: number | null = null;
    if (event.key === "ArrowRight") next = Math.min(index + 1, last);
    else if (event.key === "ArrowLeft") next = Math.max(index - 1, 0);
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const spot = placement.get(index);
      const column = spot ? layout[spot.column] : undefined;
      const row = spot ? spot.row + (event.key === "ArrowDown" ? 1 : -1) : -1;
      if (column && row >= 0 && row < column.length) next = column[row]!.index;
    } else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    else if (event.key === "o" || event.key === "O") {
      event.preventDefault();
      onOpenImage(items[index]!.path, items);
      return;
    }
    if (next !== null && next !== index) {
      event.preventDefault();
      focusTile(next);
    }
  };

  const tile = (item: GalleryItem, index: number, height: number) => {
    const primary = item.pages[0];
    const name = item.path.slice(item.path.lastIndexOf("/") + 1);
    const title = primary?.title ?? name;
    return (
      <article
        key={item.path}
        className="gallery-tile"
        role="listitem"
        data-testid="gallery-tile"
        data-path={item.path}
        // The layout's own estimate, so an off-screen tile reserves the right
        // height instead of the 180 px fallback and the scrollbar stays steady.
        style={{ containIntrinsicSize: `auto ${Math.round(height)}px` }}
      >
        <button
          ref={(element) => {
            tileRefs.current[index] = element;
          }}
          type="button"
          className="gallery-tile-open"
          tabIndex={index === activeIndex ? 0 : -1}
          onFocus={() => setFocusIndex(index)}
          onKeyDown={(event) => onTileKeyDown(event, index)}
          onClick={() => primary && onOpenPage(primary.id, item.path)}
          disabled={!primary}
          aria-label={t("gallery.tileLabel", { name, title })}
        >
          <span className="gallery-tile-image">
            <img
              src={fileUrl(item.path)}
              alt=""
              loading="lazy"
              decoding="async"
              width={item.width ?? undefined}
              height={item.height ?? undefined}
              draggable={false}
            />
          </span>
          <span className="gallery-tile-overlay" aria-hidden="true">
            <span className="gallery-tile-title">{title}</span>
            {item.pageCount > 1 ? (
              <span className="gallery-tile-count">{t("gallery.pageCount", { count: item.pageCount })}</span>
            ) : null}
          </span>
        </button>
        <button
          type="button"
          className="gallery-tile-action"
          tabIndex={-1}
          data-testid="gallery-open-image"
          onClick={() => onOpenImage(item.path, items)}
          title={t("gallery.openImage")}
          aria-label={t("gallery.openImage")}
        >
          <Icon name="externalLink" size={14} />
        </button>
      </article>
    );
  };

  const filtersActive = hasFilters(route);
  const showResultCount = !loading && error === null;

  return (
    <section ref={viewRef} className="gallery-view" aria-label={t("gallery.title")} data-testid="gallery-view">
      <header className="gallery-header">
        <div>
          <h2>{t("gallery.title")}</h2>
          <p className="gallery-subtitle">{t("gallery.subtitle")}</p>
        </div>
      </header>
      <div className="gallery-filters">
        <input
          type="search"
          className="gallery-filter gallery-filter-search"
          placeholder={t("gallery.searchPlaceholder")}
          aria-label={t("gallery.searchLabel")}
          value={searchText}
          onChange={(event) => setSearchText(event.target.value)}
        />
        <label className="gallery-filter-select">
          <span className="visually-hidden">{t("gallery.folderFilter")}</span>
          <select
            aria-label={t("gallery.folderFilter")}
            value={route.folder}
            onChange={(event) => applyRoute({ folder: event.target.value })}
          >
            <option value="">{t("gallery.allFolders")}</option>
            {folders.map((folder) => (
              <option key={folder} value={folder}>
                {folder}
              </option>
            ))}
          </select>
        </label>
        <label className="gallery-filter-select">
          <span className="visually-hidden">{t("gallery.tagFilter")}</span>
          <select
            aria-label={t("gallery.tagFilter")}
            value={route.tag}
            onChange={(event) => applyRoute({ tag: event.target.value })}
          >
            <option value="">{t("gallery.allTags")}</option>
            {tags.map((tag) => (
              <option key={tag} value={tag}>
                {tag}
              </option>
            ))}
          </select>
        </label>
        <label className="gallery-filter-select">
          <span className="visually-hidden">{t("gallery.sort")}</span>
          <select
            aria-label={t("gallery.sort")}
            value={route.sort}
            onChange={(event) => applyRoute({ sort: event.target.value === "file" ? "file" : "page" })}
          >
            <option value="page">{t("gallery.sortPage")}</option>
            <option value="file">{t("gallery.sortFile")}</option>
          </select>
        </label>
        {filtersActive ? (
          <button type="button" className="link-button" onClick={clearFilters}>
            {t("gallery.clearFilters")}
          </button>
        ) : null}
      </div>
      <p className="visually-hidden">
        {t("gallery.keysHint")}
      </p>
      {showResultCount ? (
        <p className="gallery-result-count" role="status" aria-live="polite">
          {t("gallery.resultCount", { count: total })}
        </p>
      ) : null}
      {loading ? (
        <div className="gallery-state" data-testid="gallery-loading">
          <p>{t("gallery.loading")}</p>
        </div>
      ) : error ? (
        <div className="empty-state" data-testid="gallery-error">
          <span className="empty-state-icon" aria-hidden="true">
            <Icon name="monitor" size={26} />
          </span>
          <h2>{t("gallery.loadFailed")}</h2>
          <p>{error}</p>
          <button type="button" className="button-primary" onClick={() => void load(route, undefined, "reset")}>
            {t("gallery.retry")}
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="empty-state" data-testid={filtersActive ? "gallery-no-match" : "gallery-empty"}>
          <span className="empty-state-icon" aria-hidden="true">
            <Icon name="image" size={26} />
          </span>
          <h2>{filtersActive ? t("gallery.noMatch") : t("gallery.empty")}</h2>
          {filtersActive ? null : <p>{t("gallery.emptyHint")}</p>}
          {filtersActive ? (
            <button type="button" className="button-primary" onClick={clearFilters}>
              {t("gallery.clearFilters")}
            </button>
          ) : null}
        </div>
      ) : (
        <>
          <div className="gallery-grid" role="list" data-testid="gallery-grid">
            {layout.map((column, columnIndex) => (
              <div className="gallery-column" role="presentation" key={columnIndex}>
                {column.map(({ item, index, height }) => tile(item, index, height))}
              </div>
            ))}
          </div>
          <div ref={sentinelRef} className="gallery-sentinel" data-testid="gallery-sentinel" aria-hidden="true" />
          {loadingMore ? <p className="gallery-more">{t("gallery.loadingMore")}</p> : null}
          {moreError !== null ? (
            <p className="gallery-more" role="alert">
              {moreError}{" "}
              <button type="button" className="link-button" onClick={() => void load(route, cursor, "append")}>
                {t("gallery.retry")}
              </button>
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
