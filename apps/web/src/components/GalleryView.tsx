/**
 * The image gallery (#6iqdzmnp, spec/api v1.37): a Pinterest-like wall of every
 * image used by a page's embeds or its cover. One tile per vault image; a click
 * opens the page, scrolled to that image, and a second action opens the image.
 *
 * The grid renders images themselves (no server-side resizing, @lead's ruling),
 * lazily: only tiles near the viewport load and decode, and the browser skips
 * layout/paint of far-off tiles through `content-visibility`. More pages load
 * as the end of the grid comes into view.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { GalleryItem, PageId } from "@gumply/core";
import { api, fileUrl } from "../api/client.js";
import { errorMessage } from "../lib/errors.js";
import { useT } from "../i18n/index.js";
import { Icon } from "./Icon.js";
import "./gallery.css";

const PAGE_SIZE = 60;

export interface GalleryViewProps {
  /** Open the page at the image (`?image=`), so the editor can scroll to it. */
  onOpenPage: (id: PageId, image: string) => void;
  /** Open the image itself (a new tab, or the desktop viewer). */
  onOpenImage: (path: string) => void;
}

export function GalleryView({ onOpenPage, onOpenImage }: GalleryViewProps) {
  const t = useT();
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const requestRef = useRef(0);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const loadMore = useCallback(async (from: string | undefined, replace: boolean) => {
    const token = requestRef.current + 1;
    requestRef.current = token;
    if (replace) {
      setLoading(true);
      setError(null);
    } else {
      setLoadingMore(true);
      setMoreError(null);
    }
    try {
      const page = await api.gallery({ cursor: from, limit: PAGE_SIZE });
      if (requestRef.current !== token) return;
      setItems((current) => (replace ? page.items : [...current, ...page.items]));
      setCursor(page.nextCursor);
    } catch (failure) {
      if (requestRef.current !== token) return;
      if (replace) setError(errorMessage(failure));
      else setMoreError(errorMessage(failure));
    } finally {
      if (requestRef.current === token) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadMore(undefined, true);
    return () => {
      requestRef.current += 1;
    };
  }, [loadMore]);

  // Load the next page when the end of the grid comes near.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || cursor === undefined || loading || loadingMore || moreError !== null) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadMore(cursor, false);
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [cursor, loading, loadingMore, moreError, loadMore, items.length]);

  const tile = (item: GalleryItem) => {
    const primary = item.pages[0];
    const name = item.path.slice(item.path.lastIndexOf("/") + 1);
    const title = primary?.title ?? name;
    return (
      <article key={item.path} className="gallery-tile" data-testid="gallery-tile" data-path={item.path}>
        <button
          type="button"
          className="gallery-tile-open"
          onClick={() => primary && onOpenPage(primary.id, item.path)}
          disabled={!primary}
          aria-label={t("gallery.tileLabel", { name, title })}
        >
          <span className="gallery-tile-image">
            <img
              src={fileUrl(item.path)}
              alt={name}
              loading="lazy"
              decoding="async"
              width={item.width ?? undefined}
              height={item.height ?? undefined}
              draggable={false}
            />
          </span>
          <span className="gallery-tile-overlay">
            <span className="gallery-tile-title">{title}</span>
            {item.pageCount > 1 ? (
              <span className="gallery-tile-count">{t("gallery.pageCount", { count: item.pageCount })}</span>
            ) : null}
          </span>
        </button>
        <button
          type="button"
          className="gallery-tile-action"
          data-testid="gallery-open-image"
          onClick={() => onOpenImage(item.path)}
          title={t("gallery.openImage")}
          aria-label={t("gallery.openImage")}
        >
          <Icon name="externalLink" size={14} />
        </button>
      </article>
    );
  };

  return (
    <section className="gallery-view" aria-label={t("gallery.title")} data-testid="gallery-view">
      <header className="gallery-header">
        <div>
          <h2>{t("gallery.title")}</h2>
          <p className="gallery-subtitle">{t("gallery.subtitle")}</p>
        </div>
      </header>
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
          <button type="button" className="button-primary" onClick={() => void loadMore(undefined, true)}>
            {t("gallery.retry")}
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="empty-state" data-testid="gallery-empty">
          <span className="empty-state-icon" aria-hidden="true">
            <Icon name="image" size={26} />
          </span>
          <h2>{t("gallery.empty")}</h2>
          <p>{t("gallery.emptyHint")}</p>
        </div>
      ) : (
        <>
          <div className="gallery-grid" data-testid="gallery-grid">
            {items.map(tile)}
          </div>
          <div ref={sentinelRef} className="gallery-sentinel" data-testid="gallery-sentinel" aria-hidden="true" />
          {loadingMore ? <p className="gallery-more">{t("gallery.loadingMore")}</p> : null}
          {moreError !== null ? (
            <p className="gallery-more" role="alert">
              {moreError}{" "}
              <button type="button" className="link-button" onClick={() => void loadMore(cursor, false)}>
                {t("gallery.retry")}
              </button>
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}
