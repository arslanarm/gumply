/**
 * Ink over a note page (#u5biwz4b step 2, plan/page-ink).
 *
 * A pen/eraser layer over the editor's content column. Strokes are absolute
 * points in that column, kept in the hidden `.gumply/ink/` sidecar; the note's
 * Markdown is never written for ink. Block/text anchoring arrives in step 3,
 * so for now the layer follows the fixed content width.
 */
import type { Editor as TipTapEditor } from "@tiptap/react";
import { emptyPageInk, type PageInkDocument, type PageInkStroke } from "@gumply/core";
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api } from "../api/client.js";
import { PALETTE } from "../board/colors.js";
import { BoardIcon } from "../board/icons.js";
import { inkPath } from "../board/ink.js";
import { loadPenPref, PEN_WIDTHS, PEN_WIDTH_KEYS, savePenPref, type PenPref } from "../board/pen.js";
import { t, useT } from "../i18n/index.js";
import { isTypingTarget, layoutKey } from "../lib/shortcuts.js";
import "./page-ink.css";

type InkMode = "off" | "pen" | "eraser";

const PRESET_INK: Record<string, string> = {
  "1": "var(--page-ink-c1)",
  "2": "var(--page-ink-c2)",
  "3": "var(--page-ink-c3)",
  "4": "var(--page-ink-c4)",
  "5": "var(--page-ink-c5)",
  "6": "var(--page-ink-c6)",
};

/** A preset or hex colour as CSS; anything else means the theme's default ink. */
function inkColor(color: string | undefined): string {
  if (color === undefined) return "var(--page-ink-default)";
  return PRESET_INK[color] ?? (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(color) ? color : "var(--page-ink-default)");
}

let strokeSeq = 0;
const strokeId = (): string => `ink-${Date.now().toString(36)}-${(strokeSeq++).toString(36)}`;

const round = (value: number): number => Math.round(value * 10) / 10;

export function PageInk({ pageId, editor, readOnly = false }: {
  pageId: string;
  editor: TipTapEditor | null;
  readOnly?: boolean;
}) {
  useT();
  const [ink, setInk] = useState<PageInkDocument>(emptyPageInk);
  const [pen, setPen] = useState<PenPref>(() => loadPenPref(window.localStorage));
  const [mode, setMode] = useState<InkMode>("off");
  const [live, setLive] = useState<Array<[number, number]> | null>(null);
  const liveRef = useRef<Array<[number, number]> | null>(null);
  const [loaded, setLoaded] = useState(false);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const inkRef = useRef(ink);
  inkRef.current = ink;
  const saveTimer = useRef<number | null>(null);
  const dirty = useRef(false);

  useEffect(() => {
    savePenPref(window.localStorage, pen);
  }, [pen]);

  const flush = useCallback(() => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (!dirty.current) return;
    dirty.current = false;
    void api.saveInk(pageId, inkRef.current).catch(() => undefined);
  }, [pageId]);

  const update = useCallback(
    (next: PageInkDocument) => {
      inkRef.current = next;
      setInk(next);
      dirty.current = true;
      if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        saveTimer.current = null;
        if (!dirty.current) return;
        dirty.current = false;
        void api.saveInk(pageId, inkRef.current).catch(() => undefined);
      }, 400);
    },
    [pageId],
  );

  // Load the page's strokes; a missing or corrupt sidecar is just "no ink".
  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    setInk(emptyPageInk());
    inkRef.current = emptyPageInk();
    api
      .ink(pageId)
      .then((doc) => {
        if (cancelled) return;
        inkRef.current = doc;
        setInk(doc);
        setLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [pageId]);

  // Save whatever is pending when the page changes or the editor closes.
  useEffect(() => () => flush(), [flush]);

  // Drawing takes the caret and keyboard away from the text; leaving gives them back.
  useEffect(() => {
    if (!editor || readOnly) return;
    if (mode === "off") {
      editor.setEditable(true);
      return;
    }
    editor.setEditable(false);
    editor.commands.blur();
    return () => {
      if (!readOnly) editor.setEditable(true);
    };
  }, [editor, mode, readOnly]);

  // P toggles the pen and E the eraser when the text isn't taking the key; Escape leaves.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && mode !== "off") {
        event.preventDefault();
        setMode("off");
        liveRef.current = null;
        setLive(null);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
      const key = layoutKey(event);
      if (key === "p") {
        event.preventDefault();
        setMode((current) => (current === "pen" ? "off" : "pen"));
      } else if (key === "e") {
        event.preventDefault();
        setMode((current) => (current === "eraser" ? "off" : "eraser"));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode]);

  useEffect(() => {
    if (mode === "off" && live) {
      liveRef.current = null;
      setLive(null);
    }
  }, [mode, live]);

  const drawable = !readOnly && loaded;

  const localPoint = (event: ReactPointerEvent): [number, number] => {
    const rect = layerRef.current?.getBoundingClientRect();
    return [round(event.clientX - (rect?.left ?? 0)), round(event.clientY - (rect?.top ?? 0))];
  };

  const eraseAt = (point: [number, number]): void => {
    const [x, y] = point;
    const hits = inkRef.current.strokes.filter((stroke) =>
      stroke.points.some(([px, py]) => Math.hypot(px - x, py - y) <= stroke.width / 2 + 5),
    );
    if (hits.length === 0) return;
    const gone = new Set(hits.map((stroke) => stroke.id));
    update({ ...inkRef.current, strokes: inkRef.current.strokes.filter((stroke) => !gone.has(stroke.id)) });
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!drawable || mode === "off" || event.button !== 0) return;
    event.preventDefault();
    const point = localPoint(event);
    if (mode === "eraser") {
      eraseAt(point);
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    liveRef.current = [point];
    setLive([point]);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!drawable || mode === "off") return;
    if (mode === "eraser") {
      if (event.buttons === 1) eraseAt(localPoint(event));
      return;
    }
    const current = liveRef.current;
    if (!current) return;
    const point = localPoint(event);
    const last = current[current.length - 1];
    if (last && Math.hypot(point[0] - last[0], point[1] - last[1]) < 1.5) return;
    liveRef.current = [...current, point];
    setLive(liveRef.current);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const points = liveRef.current;
    if (!points) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    liveRef.current = null;
    setLive(null);
    if (points.length < 2) return;
    const stroke: PageInkStroke = {
      id: strokeId(),
      width: pen.width,
      points,
      ...(pen.color ? { color: pen.color } : {}),
    };
    update({ ...inkRef.current, strokes: [...inkRef.current.strokes, stroke] });
  };

  return (
    <>
      <div className="page-ink-toolbar-anchor">
        {readOnly ? null : (
          <div className="page-ink-toolbar" role="toolbar" aria-label={t("page.ink.title")} data-testid="page-ink-toolbar">
            <button
              type="button"
              className={`page-ink-button${mode === "pen" ? " is-active" : ""}`}
              aria-label={t("page.ink.pen")}
              aria-pressed={mode === "pen"}
              data-tooltip={`${t("page.ink.pen")} · P`}
              data-testid="page-ink-pen"
              onClick={() => setMode((current) => (current === "pen" ? "off" : "pen"))}
            >
              <BoardIcon name="pen" size={16} />
            </button>
            <button
              type="button"
              className={`page-ink-button${mode === "eraser" ? " is-active" : ""}`}
              aria-label={t("page.ink.eraser")}
              aria-pressed={mode === "eraser"}
              data-tooltip={`${t("page.ink.eraser")} · E`}
              data-testid="page-ink-eraser"
              onClick={() => setMode((current) => (current === "eraser" ? "off" : "eraser"))}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 20H5l-2-2 9-9 5 5-4 4H8z" />
                <path d="M12 9l5-5 5 5-5 5" />
              </svg>
            </button>
            {mode === "off" ? null : (
              <>
                <span className="page-ink-divider" aria-hidden="true" />
                <div className="page-ink-colors" role="group" aria-label={t("board.pen.color")}>
                  {PALETTE.map((entry) => (
                    <button
                      key={entry.value ?? "default"}
                      type="button"
                      className={`page-ink-swatch${entry.value === undefined ? " is-default" : ""}${pen.color === entry.value ? " is-active" : ""}`}
                      style={entry.value === undefined ? undefined : { background: inkColor(entry.value) }}
                      aria-label={entry.value === undefined ? t("board.pen.defaultInk") : entry.label}
                      aria-pressed={pen.color === entry.value}
                      data-testid={`page-ink-color-${entry.value ?? "default"}`}
                      onClick={() => setPen((current) => ({ ...current, color: entry.value }))}
                    />
                  ))}
                </div>
                <div className="page-ink-widths" role="group" aria-label={t("board.pen.width")}>
                  {PEN_WIDTHS.map((width) => (
                    <button
                      key={width}
                      type="button"
                      className={`page-ink-width${pen.width === width ? " is-active" : ""}`}
                      aria-label={t(PEN_WIDTH_KEYS[width])}
                      aria-pressed={pen.width === width}
                      data-testid={`page-ink-width-${width}`}
                      onClick={() => setPen((current) => ({ ...current, width }))}
                    >
                      <span style={{ height: `${width}px` }} />
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>
      <div
        ref={layerRef}
        className={`page-ink-layer${mode === "off" ? "" : " is-active"}${mode === "eraser" ? " is-eraser" : ""}`}
        data-testid="page-ink-layer"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <svg className="page-ink-svg" width="100%" height="100%" aria-hidden="true">
          {ink.strokes.map((stroke) => (
            <path
              key={stroke.id}
              d={inkPath(stroke.points, stroke.width)}
              fill={inkColor(stroke.color)}
              data-testid="page-ink-stroke"
              data-color={stroke.color ?? "default"}
            />
          ))}
          {live && live.length > 1 ? (
            <path d={inkPath(live, pen.width, false)} fill={inkColor(pen.color)} className="page-ink-live" />
          ) : null}
        </svg>
      </div>
    </>
  );
}
