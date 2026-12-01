/**
 * Image gallery block (format v1.5, D50, plan/image-blocks): the callout's
 * images laid out with the Gallery view's masonry (`lib/masonry`), 2–5 columns
 * by width. A single click on a tile selects the block (as a carousel slide
 * does), a double-click opens the in-app viewer at that image, and the
 * right-click menu's Open image does the same. Adding, removing and reordering
 * come from the block's own actions.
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
import { imageBlockRef, moveImageInBlock, removeImageFromBlock } from "../editor/image-blocks/commands.js";
import { requestImageBlockUpload } from "../editor/image-blocks/upload.js";
import { handleImageBlockDrop, hasFileDrop, hasImageDrop } from "../editor/image-blocks/drop.js";
import { ImageBlockPicker } from "./ImageBlockPicker.js";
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
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [gridWidth, setGridWidth] = useState(0);
  const [natural, setNatural] = useState<Record<number, { width: number; height: number }>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dropTarget, setDropTarget] = useState(false);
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

  // Drop an OS image or a vault image dragged from Gumply onto the block.
  useEffect(() => {
    const wrapper = frameRef.current?.closest<HTMLElement>(".image-block-gallery");
    if (!wrapper) return;
    const onDragOver = (event: DragEvent) => {
      if (!hasImageDrop(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setDropTarget(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (event.target === wrapper) setDropTarget(false);
    };
    const onDrop = (event: DragEvent) => {
      setDropTarget(false);
      const data = event.dataTransfer;
      const pos = getPos();
      if (!data || typeof pos !== "number") return;
      const handled = handleImageBlockDrop(editor, pos, data);
      if (handled || hasFileDrop(data)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    wrapper.addEventListener("dragover", onDragOver, true);
    wrapper.addEventListener("dragleave", onDragLeave, true);
    wrapper.addEventListener("drop", onDrop, true);
    return () => {
      wrapper.removeEventListener("dragover", onDragOver, true);
      wrapper.removeEventListener("dragleave", onDragLeave, true);
      wrapper.removeEventListener("drop", onDrop, true);
    };
  }, [editor, getPos]);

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

  const remove = (index: number) => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    const ref = imageBlockRef(editor.state, pos);
    if (!ref) return;
    const tr = removeImageFromBlock(editor.state, ref, index);
    if (tr) {
      editor.view.dispatch(tr);
      editor.view.focus();
    }
  };

  const move = (index: number, to: number) => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    const ref = imageBlockRef(editor.state, pos);
    if (!ref) return;
    const tr = moveImageInBlock(editor.state, ref, index, to);
    if (tr) {
      editor.view.dispatch(tr);
      editor.view.focus();
    }
  };

  const pick = () => fileRef.current?.click();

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
      className={`image-block-gallery${selected ? " is-selected" : ""}${dropTarget ? " is-drop-target" : ""}`}
      data-testid="image-gallery"
      {...{ [GALLERY_ATTR]: "gallery" }}
      data-image-block="gallery"
      role="group"
      aria-label={label}
      tabIndex={0}
    >
      <div className="gallery-block-toolbar" contentEditable={false}>
        <button
          type="button"
          className="gallery-block-add"
          data-testid="gallery-add"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setPickerOpen(true)}
        >
          {t("imageBlocks.add")}
        </button>
      </div>
      {pickerOpen && typeof getPos() === "number" ? (
        <ImageBlockPicker
          editor={editor}
          blockPos={getPos() as number}
          onUpload={() => {
            setPickerOpen(false);
            pick();
          }}
          onClose={() => {
            setPickerOpen(false);
            selectBlock();
          }}
          onError={(message) => env.reportError?.(message)}
        />
      ) : null}
      <input
        ref={fileRef}
        className="visually-hidden"
        type="file"
        accept="image/*"
        multiple
        data-testid="gallery-add-input"
        onChange={(event) => {
          const pos = getPos();
          if (typeof pos === "number" && event.target.files) requestImageBlockUpload(pos, [...event.target.files]);
          event.target.value = "";
        }}
      />
      {images.length === 0 ? (
        <button type="button" className="gallery-block-empty" onMouseDown={(event) => event.preventDefault()} onClick={() => setPickerOpen(true)}>
          {t("imageBlocks.add")}
        </button>
      ) : null}
      <div className="gallery-block-grid" ref={frameRef}>
        {columns.map((column, columnIndex) => (
          <div className="gallery-block-column" key={columnIndex}>
            {column.map(({ item, height }) => {
              const url = urlForLink(item.src, env, "image", item.obsidian);
              return (
                <div
                  key={item.index}
                  className="gallery-block-tile"
                  data-testid="gallery-block-tile"
                  data-image-index={item.index}
                  style={{ height: `${Math.round(height)}px` }}
                  role="group"
                  aria-label={item.caption || item.name}
                >
                  <button
                    type="button"
                    className="gallery-block-open"
                    aria-label={item.caption || item.name}
                    onClick={selectBlock}
                    onDoubleClick={(event) => {
                      if (!url || !env.openImage) {
                        selectBlock();
                        return;
                      }
                      event.preventDefault();
                      event.stopPropagation();
                      env.openImage(url, event.currentTarget.querySelector("img"));
                    }}
                  >
                    {url ? (
                      <img src={url} alt={item.caption} loading="lazy" draggable={false} onLoad={(event) => rememberSize(item.index, event.currentTarget)} />
                    ) : (
                      <span className="gallery-block-missing">{t("image.unavailable", { name: item.caption || item.name })}</span>
                    )}
                  </button>
                  {item.caption ? (
                    <span className="gallery-block-caption" aria-hidden="true">
                      {item.caption}
                    </span>
                  ) : null}
                  <span className="gallery-block-controls" contentEditable={false}>
                    <button type="button" data-testid="gallery-move-earlier" aria-label={t("imageBlocks.moveEarlier")} disabled={item.index === 0} onClick={() => move(images.indexOf(item), images.indexOf(item) - 1)}>
                      ‹
                    </button>
                    <button type="button" data-testid="gallery-move-later" aria-label={t("imageBlocks.moveLater")} disabled={images.indexOf(item) === images.length - 1} onClick={() => move(images.indexOf(item), images.indexOf(item) + 1)}>
                      ›
                    </button>
                    <button type="button" data-testid="gallery-remove" aria-label={t("imageBlocks.remove")} onClick={() => remove(images.indexOf(item))}>
                      ×
                    </button>
                  </span>
                </div>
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
