/**
 * Image carousel block (format v1.5, D50, plan/image-blocks): one horizontal
 * track of the block's image children, scroll-snapped, with previous/next
 * buttons, a position counter and ←/→/Home/End keys. Several images show at
 * once depending on the block's own width (3 / 2 / 1, measured with a
 * ResizeObserver so columns work too); navigation moves by one image. The
 * images are ordinary image blocks, so their captions edit as usual; a block
 * image has no resize handles here (v1).
 */
import { NodeViewContent, NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { NodeSelection } from "@tiptap/pm/state";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type FocusEvent } from "react";
import { useT } from "../i18n/index.js";
import { GALLERY_ATTR } from "../editor/image-blocks/markdown.js";
import { imageBlockRef, moveImageInBlock, removeImageFromBlock } from "../editor/image-blocks/commands.js";
import { requestImageBlockUpload } from "../editor/image-blocks/upload.js";
import { handleImageBlockDrop, hasFileDrop, hasImageDrop } from "../editor/image-blocks/drop.js";
import { useWikiLinkEnvironment } from "../editor/wikilink/link-store.js";
import { ImageBlockPicker } from "./ImageBlockPicker.js";
import "./image-blocks.css";

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

export function ImageCarouselView({ node, selected, editor, getPos }: NodeViewProps) {
  const t = useT();
  const env = useWikiLinkEnvironment();
  const frameRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [index, setIndex] = useState(0);
  // The footer's target: the slide the user last pressed, kept on screen.
  const [current, setCurrent] = useState(0);
  const [visible, setVisible] = useState(1);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dropTarget, setDropTarget] = useState(false);
  const indexRef = useRef(0);
  indexRef.current = index;
  // A programmatic scroll's intermediate positions must not move the counter back.
  const programmaticUntil = useRef(0);
  /** A press selected this block; the arrow keys belong to it until the user clicks elsewhere. */
  const activeRef = useRef(false);
  const count = node.childCount;
  // Never more images visible than the block holds; at least one slot.
  const shown = Math.max(1, Math.min(count || 1, visible));
  const maxIndex = Math.max(0, count - shown);
  // Every image fits: navigation and the counter have nothing to say.
  const fitsAll = count <= shown;
  const label = String(node.attrs.label ?? "") || t("imageBlocks.carouselLabel");
  // The visible counter, and a spoken form that does not read the dash as "to".
  const status = shown === 1
    ? { text: t("imageBlocks.single", { index: index + 1, total: count }), aria: t("imageBlocks.singleAria", { index: index + 1, total: count }) }
    : { text: t("imageBlocks.range", { start: index + 1, end: index + shown, total: count }), aria: t("imageBlocks.rangeAria", { start: index + 1, end: index + shown, total: count }) };
  // #ayhbwc8m: at one tile the next one peeks in from the right, and the
  // arrows move to the footer (over the image they would cover that peek).
  const single = !fitsAll && shown === 1;

  // The visible count follows the block's own width, not the window, so a
  // carousel inside a column uses the column's width.
  useEffect(() => {
    const element = frameRef.current;
    if (!element) return;
    const update = (width: number) => {
      // The default editor column is ~660 px wide, so 3 fit there; narrow
      // columns and mobile fall back to 2 and 1.
      const next = width >= 600 ? 3 : width >= 440 ? 2 : 1;
      setVisible((current) => (current === next ? current : next));
    };
    update(element.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? element.getBoundingClientRect().width;
      update(width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Drop an OS image or a vault image dragged from Gumply onto the carousel.
  useEffect(() => {
    const wrapper = frameRef.current?.closest<HTMLElement>(".image-block-carousel");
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

  const track = useCallback(
    () => frameRef.current?.querySelector<HTMLElement>("[data-node-view-content]") ?? null,
    [],
  );
  // The images sit inside Tiptap's React content wrapper, not directly in the track.
  const slides = useCallback(() => {
    const element = track();
    if (!element) return [] as HTMLElement[];
    const inner = element.querySelector<HTMLElement>(":scope > [data-node-view-content-react]") ?? element;
    return [...inner.children] as HTMLElement[];
  }, [track]);

  const goTo = useCallback(
    (next: number) => {
      const element = track();
      if (!element) return;
      const clamped = Math.max(0, Math.min(maxIndex, next));
      programmaticUntil.current = Date.now() + 700;
      const slide = slides()[clamped];
      element.scrollTo({ left: slide?.offsetLeft ?? clamped * element.clientWidth, behavior: reducedMotion() ? "auto" : "smooth" });
      setIndex(clamped);
    },
    [maxIndex, slides, track],
  );

  // The counter follows a native trackpad/touch scroll too.
  useEffect(() => {
    const element = track();
    if (!element) return;
    const onScroll = () => {
      if (Date.now() < programmaticUntil.current) return;
      // The slide nearest the scroll position, so a narrower slide can't drift it.
      const all = slides();
      let nearest = 0;
      let distance = Number.POSITIVE_INFINITY;
      all.forEach((slide, position) => {
        const gap = Math.abs(slide.offsetLeft - element.scrollLeft);
        if (gap < distance) {
          distance = gap;
          nearest = position;
        }
      });
      setIndex(Math.max(0, Math.min(maxIndex, nearest)));
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, [maxIndex, slides, track]);

  // A resize or an added/removed image can leave the first visible slide past
  // the last reachable position: pull the track back to a real position.
  useEffect(() => {
    setIndex((value) => Math.max(0, Math.min(maxIndex, value)));
  }, [maxIndex]);

  // Then move the track itself: after a 3→1 resize the old scroll offset no
  // longer means the same slide, so the counter and the track would disagree.
  useEffect(() => {
    const element = track();
    if (!element) return;
    const target = Math.max(0, Math.min(maxIndex, indexRef.current));
    const slide = slides()[target];
    if (!slide) return;
    programmaticUntil.current = Date.now() + 700;
    element.scrollTo({ left: slide.offsetLeft, behavior: "auto" });
  }, [count, maxIndex, slides, track]);

  // The current image stays on screen: navigation (or a resize) pulls it into
  // the visible window, and adding/removing an image keeps it in range.
  useEffect(() => {
    setCurrent((value) => {
      const last = Math.max(0, count - 1);
      const first = Math.min(index, last);
      return Math.max(first, Math.min(last, Math.min(first + shown - 1, value)));
    });
  }, [count, index, shown]);

  // Mark the footer's target in the DOM; Tiptap's slide wrappers hold the image.
  // `before`/`after` are about the visible window (not the footer's target), so
  // a peeking neighbour aligns its picture toward the edge it shows on
  // (#ayhbwc8m review): left-aligned after the window, right-aligned before it.
  useEffect(() => {
    const all = slides();
    all.forEach((slide, at) => {
      const image = slide.querySelector<HTMLElement>("[data-testid='image-block']") ?? slide;
      if (at === current) image.dataset.carouselCurrent = "true";
      else delete image.dataset.carouselCurrent;
      if (at < index) image.dataset.carouselBefore = "true";
      else delete image.dataset.carouselBefore;
      if (at > index + shown - 1) image.dataset.carouselAfter = "true";
      else delete image.dataset.carouselAfter;
      if (image !== slide) {
        delete slide.dataset.carouselCurrent;
        delete slide.dataset.carouselBefore;
        delete slide.dataset.carouselAfter;
      }
    });
  });

  /** Put the editor's selection on the block, so its keys are ours. */
  const remove = (at: number) => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    const ref = imageBlockRef(editor.state, pos);
    if (!ref) return;
    const tr = removeImageFromBlock(editor.state, ref, at);
    if (tr) {
      editor.view.dispatch(tr);
      editor.view.focus();
    }
  };

  const move = (from: number, to: number) => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    const ref = imageBlockRef(editor.state, pos);
    if (!ref) return;
    const tr = moveImageInBlock(editor.state, ref, from, to);
    if (tr) {
      editor.view.dispatch(tr);
      editor.view.focus();
    }
  };

  /** Shift the window just enough to show `target`, so a moved current stays on screen. */
  const reveal = (target: number) => {
    const first = indexRef.current;
    const next = target < first ? target : target > first + shown - 1 ? target - shown + 1 : first;
    const clamped = Math.max(0, Math.min(maxIndex, next));
    if (clamped !== first) goTo(clamped);
  };

  const pick = () => fileRef.current?.click();

  /** One arrow; the frame overlays it at full width, the footer holds it at one tile. */
  const arrow = (direction: "previous" | "next", className: string) => {
    const previous = direction === "previous";
    return (
      <button
        type="button"
        className={className}
        data-testid={previous ? "carousel-previous" : "carousel-next"}
        aria-label={previous ? t("imageBlocks.previous") : t("imageBlocks.next")}
        disabled={previous ? index <= 0 : index >= maxIndex}
        contentEditable={false}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => goTo(previous ? index - 1 : index + 1)}
      >
        {previous ? "‹" : "›"}
      </button>
    );
  };

  const selectBlock = useCallback(() => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    activeRef.current = true;
    if (editor.state.selection instanceof NodeSelection && editor.state.selection.from === pos) return;
    // Focus the editor itself: a DOM focus on the block's wrapper doesn't hold
    // a ProseMirror selection.
    editor.chain().focus().setNodeSelection(pos).run();
  }, [editor, getPos]);

  // Capture the press before ProseMirror's own mouse handler, which would put a
  // text caret inside a slide. A press on the track or a slide selects the
  // block; the caption and the buttons keep their own behaviour.
  useEffect(() => {
    const wrapper = frameRef.current?.closest<HTMLElement>(".image-block-carousel");
    if (!wrapper) return;
    const onMouseDown = (event: globalThis.MouseEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest("input, textarea")) return;
      event.preventDefault();
      event.stopPropagation();
      if (target.closest("button, a")) return;
      const image = target.closest<HTMLElement>("[data-testid='image-block']");
      const all = slides();
      const at = image ? all.findIndex((slide) => slide === image || slide.contains(image)) : -1;
      if (at >= 0) setCurrent(at);
      selectBlock();
    };
    wrapper.addEventListener("mousedown", onMouseDown, true);
    return () => wrapper.removeEventListener("mousedown", onMouseDown, true);
  }, [selectBlock, slides]);

  // Arrow keys move the slides once the block is selected, wherever the DOM
  // focus ended up (a click on a slide keeps the editor focused).
  useEffect(() => {
    const block = frameRef.current?.closest<HTMLElement>(".image-block-carousel");
    if (!block) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!activeRef.current) return;
      const target = event.target as HTMLElement;
      if (target.closest("input, textarea, button")) return;
      // Moving the caret out of the block hands the arrows back to the editor.
      const pos = getPos();
      const { from, to } = editor.state.selection;
      if (typeof pos !== "number" || from < pos || to > pos + node.nodeSize) {
        activeRef.current = false;
        return;
      }
      const current = indexRef.current;
      let next: number | null = null;
      if (event.key === "ArrowRight" && current < maxIndex) next = current + 1;
      else if (event.key === "ArrowLeft" && current > 0) next = current - 1;
      else if (event.key === "Home" && current > 0) next = 0;
      else if (event.key === "End" && current < maxIndex) next = maxIndex;
      // At an edge the key is not ours: ProseMirror moves the selection out.
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      goTo(next);
    };
    const onMouseDown = (event: globalThis.MouseEvent) => {
      if (!block.contains(event.target as globalThis.Node)) activeRef.current = false;
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("mousedown", onMouseDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [editor, getPos, goTo, maxIndex, node.nodeSize]);

  return (
    <NodeViewWrapper
      as="div"
      className={`image-block-carousel${selected ? " is-selected" : ""}${dropTarget ? " is-drop-target" : ""}`}
      style={{ "--carousel-visible": shown } as CSSProperties}
      data-testid="image-carousel"
      data-carousel-peek={single ? "true" : undefined}
      {...{ [GALLERY_ATTR]: "carousel" }}
      data-image-block="carousel"
      role="group"
      aria-label={label}
      tabIndex={0}
      onFocus={(event: FocusEvent<HTMLDivElement>) => {
        if (!(event.target as HTMLElement).closest("input, button")) selectBlock();
      }}
    >
      <div className="carousel-toolbar" contentEditable={false}>
        <button
          type="button"
          className="carousel-add"
          data-testid="carousel-add"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setPickerOpen(true)}
        >
          {t("imageBlocks.add")}
        </button>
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
          tabIndex={-1}
          data-testid="carousel-add-input"
          onChange={(event) => {
            const pos = getPos();
            if (typeof pos === "number" && event.target.files) requestImageBlockUpload(pos, [...event.target.files]);
            event.target.value = "";
          }}
        />
      </div>
      <div className="carousel-frame" ref={frameRef}>
        {fitsAll || single ? null : arrow("previous", "carousel-arrow is-previous")}
        <NodeViewContent as="div" className="carousel-track" data-testid="carousel-track" />
        {fitsAll || single ? null : arrow("next", "carousel-arrow is-next")}
      </div>
      <div className="carousel-footer" contentEditable={false}>
        {/* #ayhbwc8m review: the move/remove pair shares ‹ › with the navigation
            arrows, so it is hidden while the block is unselected — but stays
            in the layout (visibility, not display), so selecting never moves
            the page and full-width blocks keep rc.11's height. */}
        <span
          className={`carousel-controls${selected ? "" : " is-hidden"}`}
          {...(!selected ? { inert: "" } : {})}
          aria-hidden={selected ? undefined : "true"}
        >
            <button
              type="button"
              data-testid="carousel-move-earlier"
              tabIndex={selected ? 0 : -1}
              aria-label={t("imageBlocks.moveEarlierNumbered", { index: current + 1 })}
              disabled={count === 0 || current <= 0}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const target = current - 1;
                move(current, target);
                setCurrent(target);
                reveal(target);
              }}
            >
              ‹
            </button>
            <button
              type="button"
              data-testid="carousel-move-later"
              tabIndex={selected ? 0 : -1}
              aria-label={t("imageBlocks.moveLaterNumbered", { index: current + 1 })}
              disabled={count === 0 || current >= count - 1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const target = current + 1;
                move(current, target);
                setCurrent(target);
                reveal(target);
              }}
            >
              ›
            </button>
            <button
              type="button"
              data-testid="carousel-remove"
              tabIndex={selected ? 0 : -1}
              aria-label={t("imageBlocks.removeNumbered", { index: current + 1 })}
              disabled={count === 0}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => remove(current)}
            >
              ×
            </button>
        </span>
        {fitsAll ? null : single ? (
          <span className="carousel-controls carousel-nav">
            {arrow("previous", "carousel-nav-arrow")}
            <p className="carousel-status" data-testid="carousel-status">{status.text}</p>
            <span className="visually-hidden" aria-live="polite">{status.aria}</span>
            {arrow("next", "carousel-nav-arrow")}
          </span>
        ) : (
          <>
            <p className="carousel-status" data-testid="carousel-status">{status.text}</p>
            <span className="visually-hidden" aria-live="polite">{status.aria}</span>
          </>
        )}
      </div>
    </NodeViewWrapper>
  );
}
