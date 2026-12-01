/**
 * Image gallery block (format v1.5, D50, plan/image-blocks): the callout's
 * images laid out with the Gallery view's masonry (`lib/masonry`), 2–5 columns
 * by width. Tiles are display-only: the images are ordinary image blocks in
 * the document (in the hidden content), and adding, removing, reordering and
 * the image viewer come from the block's own actions in later steps.
 */
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { imageCaptionOf } from "../editor/attachments/image-width.js";
import { useWikiLinkEnvironment } from "../editor/wikilink/link-store.js";
import { useFileLinkVersion } from "../lib/file-links.js";
import { urlForLink } from "../lib/attachment-links.js";
import {
  GALLERY_GAP,
  GALLERY_TILE_MAX_HEIGHT,
  GALLERY_TILE_MIN_HEIGHT,
  galleryColumnCount,
  masonryColumns,
} from "../lib/masonry.js";
import { useT } from "../i18n/index.js";
import { GALLERY_ATTR } from "../editor/image-blocks/markdown.js";
import "./image-blocks.css";

interface BlockImage {
  index: number;
  src: string;
  obsidian: string | null;
  caption: string;
  name: string;
  width?: number;
  height?: number;
}

export function ImageGalleryView({ node, selected, editor, getPos }: NodeViewProps) {
  const t = useT();
  const env = useWikiLinkEnvironment();
  useFileLinkVersion();
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [gridWidth, setGridWidth] = useState(0);
  const [natural, setNatural] = useState<Record<number, { width: number; height: number }>>({});
  const label = String(node.attrs.label ?? "") || t("imageBlocks.galleryLabel");

  // The wall's width drives the column count (2–5), exactly as the Gallery view.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const update = () => setGridWidth(frame.clientWidth);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  const images = useMemo(() => {
    const list: BlockImage[] = [];
    node.forEach((child, _offset, index) => {
      if (child.type.name !== "image") return;
      const src = String(child.attrs.src ?? "");
      const size = natural[index];
      list.push({
        index,
        src,
        obsidian: (child.attrs.obsidian as string | null) ?? null,
        caption: imageCaptionOf(child.attrs),
        name: src.split("/").pop() || src,
        width: size?.width,
        height: size?.height,
      });
    });
    return list;
  }, [node, natural]);

  const columns = useMemo(
    () =>
      masonryColumns(images, galleryColumnCount(gridWidth), {
        width: gridWidth,
        gap: GALLERY_GAP,
        minHeight: GALLERY_TILE_MIN_HEIGHT,
        maxHeight: GALLERY_TILE_MAX_HEIGHT,
      }),
    [gridWidth, images],
  );

  const selectBlock = useCallback(() => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    editor.chain().focus().setNodeSelection(pos).run();
  }, [editor, getPos]);

  const rememberSize = (index: number, image: HTMLImageElement) => {
    if (!image.naturalWidth || !image.naturalHeight) return;
    setNatural((current) =>
      current[index]?.width === image.naturalWidth && current[index]?.height === image.naturalHeight
        ? current
        : { ...current, [index]: { width: image.naturalWidth, height: image.naturalHeight } },
    );
  };

  return (
    <NodeViewWrapper
      as="div"
      className={`md-gallery${selected ? " is-selected" : ""}`}
      data-testid="image-gallery"
      {...{ [GALLERY_ATTR]: "gallery" }}
      data-image-block="gallery"
      role="group"
      aria-label={label}
      tabIndex={0}
    >
      <div className="gallery-block-grid" ref={frameRef}>
        {columns.map((column, columnIndex) => (
          <div className="gallery-block-column" key={columnIndex}>
            {column.map(({ item, height }) => {
              const url = urlForLink(item.src, env, "image", item.obsidian);
              return (
                <button
                  type="button"
                  key={item.index}
                  className="gallery-block-tile"
                  data-testid="gallery-block-tile"
                  style={{ height: `${Math.round(height)}px` }}
                  aria-label={item.caption || item.name}
                  onClick={selectBlock}
                >
                  {url ? (
                    <img src={url} alt={item.caption} loading="lazy" draggable={false} onLoad={(event) => rememberSize(item.index, event.currentTarget)} />
                  ) : (
                    <span className="gallery-block-missing">{t("image.unavailable", { name: item.caption || item.name })}</span>
                  )}
                  {item.caption ? (
                    <span className="gallery-block-caption" aria-hidden="true">
                      {item.caption}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {/* The document's images; the tiles above are their display. */}
      <div className="gallery-block-source" aria-hidden="true">
        <NodeViewContent as="div" />
      </div>
    </NodeViewWrapper>
  );
}
