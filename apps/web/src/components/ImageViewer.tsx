/**
 * #tefrwj7j: one in-app image viewer, so an image opens large over Gumply
 * instead of in the OS image app. It fits the window, zooms with the wheel,
 * `+`/`-`/`0` and pans by dragging when zoomed; `←`/`→` step through the list
 * it was opened with. Escape or a backdrop click closes it (useModal gives the
 * focus back to the opener).
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useT } from "../i18n/index.js";
import { useModal } from "../lib/modal.js";
import { stepImageIndex, type ViewerImage } from "../lib/image-viewer.js";
import { Icon } from "./Icon.js";
import "./image-viewer.css";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 8;
const WHEEL_STEP = 1.15;
const KEY_STEP = 1.25;
const ZERO = { x: 0, y: 0 };

const clampZoom = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

export interface ImageViewerProps {
  images: readonly ViewerImage[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  /** The Gallery knows the page an image came from; a page's own images do not need it. */
  onGoToPage?: (image: ViewerImage) => void;
}

export function ImageViewer({ images, index, onIndexChange, onClose, onGoToPage }: ImageViewerProps) {
  const t = useT();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState(ZERO);
  const drag = useRef<{ pointerId: number; startX: number; startY: number; panX: number; panY: number } | null>(null);
  useModal(dialogRef);

  const image = images[Math.min(Math.max(index, 0), Math.max(images.length - 1, 0))];
  const many = images.length > 1;
  const canPan = zoom > 1.001;

  const zoomBy = useCallback((factor: number) => {
    setZoom((current) => clampZoom(current * factor));
  }, []);
  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan(ZERO);
  }, []);
  const step = useCallback(
    (delta: number) => {
      if (images.length < 2) return;
      onIndexChange(stepImageIndex(index, delta, images.length));
    },
    [images.length, index, onIndexChange],
  );

  // A new image starts fitted.
  useEffect(() => {
    setZoom(1);
    setPan(ZERO);
  }, [index]);

  // A fitted image is centred; only a zoomed one has a pan to forget.
  useEffect(() => {
    if (zoom <= 1) setPan(ZERO);
  }, [zoom]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? WHEEL_STEP : 1 / WHEEL_STEP);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      // Ctrl/Cmd+`+`/`-`/`0` and Ctrl/Cmd+arrows belong to the browser and the app (page zoom).
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        step(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        step(1);
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomBy(KEY_STEP);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomBy(1 / KEY_STEP);
      } else if (event.key === "0") {
        event.preventDefault();
        resetZoom();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose, resetZoom, step, zoomBy]);

  if (!image) return null;

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canPan || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      panX: pan.x,
      panY: pan.y,
    };
  };
  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    setPan({
      x: current.panX + event.clientX - current.startX,
      y: current.panY + event.clientY - current.startY,
    });
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <div
      className="image-viewer-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="image-viewer"
        role="dialog"
        aria-modal="true"
        aria-label={t("imageViewer.label", { name: image.name })}
        data-testid="image-viewer"
        ref={dialogRef}
      >
        <div className="image-viewer-toolbar">
          <button
            type="button"
            className="icon-button"
            data-testid="image-viewer-close"
            title={t("imageViewer.close")}
            aria-label={t("imageViewer.close")}
            onClick={onClose}
          >
            <Icon name="x" size={16} />
          </button>
          <button
            type="button"
            className="icon-button"
            data-testid="image-viewer-prev"
            title={t("imageViewer.previous")}
            aria-label={t("imageViewer.previous")}
            disabled={!many}
            onClick={() => step(-1)}
          >
            <Icon name="chevronLeft" size={16} />
          </button>
          <button
            type="button"
            className="icon-button"
            data-testid="image-viewer-next"
            title={t("imageViewer.next")}
            aria-label={t("imageViewer.next")}
            disabled={!many}
            onClick={() => step(1)}
          >
            <Icon name="chevronRight" size={16} />
          </button>
          <span className="image-viewer-position" data-testid="image-viewer-position" aria-hidden="true">
            {images.length > 1 ? t("imageViewer.position", { current: index + 1, total: images.length }) : null}
          </span>
          <span className="image-viewer-toolbar-gap" />
          <button
            type="button"
            className="icon-button"
            data-testid="image-viewer-zoom-out"
            title={t("imageViewer.zoomOut")}
            aria-label={t("imageViewer.zoomOut")}
            onClick={() => zoomBy(1 / KEY_STEP)}
          >
            <Icon name="minus" size={16} />
          </button>
          <button
            type="button"
            className="icon-button"
            data-testid="image-viewer-zoom-in"
            title={t("imageViewer.zoomIn")}
            aria-label={t("imageViewer.zoomIn")}
            onClick={() => zoomBy(KEY_STEP)}
          >
            <Icon name="plus" size={16} />
          </button>
          <button
            type="button"
            className="button-secondary image-viewer-fit"
            data-testid="image-viewer-fit"
            onClick={resetZoom}
          >
            {t("imageViewer.fit")}
          </button>
        </div>
        <div
          className={`image-viewer-stage${canPan ? " can-pan" : ""}`}
          data-testid="image-viewer-stage"
          ref={stageRef}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <img
            src={image.src}
            alt={image.name}
            className="image-viewer-image"
            data-testid="image-viewer-img"
            draggable={false}
            referrerPolicy="no-referrer"
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          />
        </div>
        <div className="image-viewer-caption">
          <span className="image-viewer-name" data-testid="image-viewer-name" title={image.name}>
            {image.name}
          </span>
          <span className="visually-hidden" aria-live="polite" data-testid="image-viewer-zoom-status">
            {t("imageViewer.zoom", { percent: Math.round(zoom * 100) })}
          </span>
          <div className="image-viewer-actions">
            {image.page && onGoToPage ? (
              <button
                type="button"
                className="button-secondary"
                data-testid="image-viewer-go-to-page"
                onClick={() => onGoToPage(image)}
              >
                {t("imageViewer.goToPage")}
              </button>
            ) : null}
            <button
              type="button"
              className="button-secondary"
              data-testid="image-viewer-system"
              onClick={() => window.open(image.src, "_blank", "noopener,noreferrer")}
            >
              {t("imageViewer.openSystem")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
