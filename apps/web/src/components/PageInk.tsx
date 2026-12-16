/**
 * Ink over a note page (#u5biwz4b step 2, plan/page-ink).
 *
 * A pen/eraser layer over the editor's content column. Strokes are absolute
 * points in that column, kept in the hidden `.gumply/ink/` sidecar; the note's
 * Markdown is never written for ink. Block/text anchoring arrives in step 3,
 * so for now the layer follows the fixed content width.
 */
import type { Editor as TipTapEditor } from "@tiptap/react";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import {
  emptyPageInk,
  pageInkArrowOutline,
  pageInkLineOutline,
  pageInkOutlineBounds,
  pageInkShapeOutline,
  type PageInkDocument,
  type PageInkPoint,
  type PageInkRange,
  type PageInkRect,
  type PageInkStroke,
  type PageShapeKind,
} from "@gumply/core";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api } from "../api/client.js";
import { inkHexClass, PALETTE } from "../board/colors.js";
import { BoardIcon } from "../board/icons.js";
import { CustomColorSwatch } from "../board/Swatch.js";
import { addRecentPenColor, loadPenPref, normalizePenHex, PEN_WIDTHS, PEN_WIDTH_KEYS, savePenPref, type PenPref } from "../board/pen.js";
import { t, useT, type MessageKey } from "../i18n/index.js";
import { registerSaver } from "../lib/pending-saves.js";
import {
  anchorDelta,
  anchorLineIndex,
  anchorText,
  matchBlockIndexInDoc,
  plainOffsetOf,
  pmPosForOffset,
  remapRange,
  startOfChild,
  topLevelIndex,
  type InkBlock,
  type InkLineBox,
} from "./page-ink-anchor.js";
import { shapeHit, shapePoints } from "./page-ink-shape.js";
import { isTypingTarget, layoutKey } from "../lib/shortcuts.js";
import "./page-ink.css";
import { WINDOW_PLACEHOLDER_CLASS } from "../editor/windowing/index.js";

type InkMode = "off" | "pen" | "eraser" | "shape";

const PAGE_SHAPES: readonly {
  shape: PageShapeKind;
  icon: "rect" | "ellipse" | "diamond" | "triangle" | "star" | "arrow" | "minus";
  labelKey: MessageKey;
}[] = [
  { shape: "rect", icon: "rect", labelKey: "board.shapes.rect" },
  { shape: "ellipse", icon: "ellipse", labelKey: "board.shapes.ellipse" },
  { shape: "diamond", icon: "diamond", labelKey: "board.shapes.diamond" },
  { shape: "triangle", icon: "triangle", labelKey: "board.shapes.triangle" },
  { shape: "star", icon: "star", labelKey: "board.shapes.star" },
  { shape: "arrow", icon: "arrow", labelKey: "board.shapes.arrow" },
  { shape: "line", icon: "minus", labelKey: "board.shapes.line" },
];
const PAGE_SHAPE_SET = new Set<string>(PAGE_SHAPES.map((item) => item.shape));
type InkPath = (points: readonly (readonly number[])[], width: number, complete?: boolean) => string;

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

/** Ink undo is capped so a long drawing session can't grow without bound. */
const MAX_INK_UNDO = 100;
const pushCapped = (stack: PageInkDocument[], doc: PageInkDocument): void => {
  stack.push(doc);
  if (stack.length > MAX_INK_UNDO) stack.shift();
};

const sameStrokeBlocks = (a: ReadonlyMap<string, InkBlock>, b: ReadonlyMap<string, InkBlock>): boolean => {
  if (a.size !== b.size) return false;
  for (const [id, block] of a) {
    const other = b.get(id);
    if (!other || other.left !== block.left || other.top !== block.top || other.text !== block.text) return false;
  }
  return true;
};

/** The start positions of the given top-level children, in one pass up to the last of them. */
function startsOfChildren(doc: ProseMirrorNode, indices: ReadonlySet<number>): Map<number, number> {
  const starts = new Map<number, number>();
  if (indices.size === 0) return starts;
  const last = Math.min(Math.max(...indices), doc.childCount - 1);
  let pos = 0;
  for (let index = 0; index <= last; index += 1) {
    if (indices.has(index)) starts.set(index, pos);
    pos += doc.child(index).nodeSize;
  }
  return starts;
}

const sameDeltas = (a: ReadonlyMap<string, [number, number]>, b: ReadonlyMap<string, [number, number]>): boolean => {
  if (a.size !== b.size) return false;
  for (const [id, delta] of a) {
    const other = b.get(id);
    if (!other || other[0] !== delta[0] || other[1] !== delta[1]) return false;
  }
  return true;
};

export function PageInk({ pageId, editor, readOnly = false }: {
  pageId: string;
  editor: TipTapEditor | null;
  readOnly?: boolean;
}) {
  useT();
  const [ink, setInk] = useState<PageInkDocument>(emptyPageInk);
  const [pen, setPen] = useState<PenPref>(() => loadPenPref(window.localStorage));
  const [mode, setMode] = useState<InkMode>("off");
  const [shapeKind, setShapeKind] = useState<PageShapeKind>("rect");
  const [fill, setFill] = useState(false);
  const [shapeDraft, setShapeDraft] = useState<{ start: PageInkPoint; current: PageInkPoint; shift: boolean } | null>(null);
  const shapeDraftRef = useRef<{ start: PageInkPoint; current: PageInkPoint; shift: boolean } | null>(null);
  const [live, setLive] = useState<PageInkPoint[] | null>(null);
  const liveRef = useRef<PageInkPoint[] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  // The measured block of each block-anchored stroke (#eps9wgvi: only those blocks are measured).
  const [strokeBlocks, setStrokeBlocks] = useState<ReadonlyMap<string, InkBlock>>(() => new Map());
  /** Where a text-range stroke's first character is now, per stroke. */
  const [rangeDeltas, setRangeDeltas] = useState<Map<string, [number, number]>>(() => new Map());
  const measureFrame = useRef<number | null>(null);
  // `perfect-freehand` is heavy: keep it out of page startup and load it only
  // once this page has ink or the pen is opened (spec/whiteboard §3).
  const [inkPathFn, setInkPathFn] = useState<InkPath | null>(null);
  const paths = useMemo(() => {
    if (!inkPathFn) return new Map<string, string>();
    return new Map(ink.strokes.map((stroke) => [stroke.id, inkPathFn(stroke.points, stroke.width)]));
  }, [ink, inkPathFn]);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const inkRef = useRef(ink);
  inkRef.current = ink;
  const pageIdRef = useRef(pageId);
  pageIdRef.current = pageId;
  const saveTimer = useRef<number | null>(null);
  const dirty = useRef(false);
  const failedRef = useRef(false);
  /** Ink's own undo history, used while pen mode is on (the text history stays ProseMirror's). */
  const undoStack = useRef<PageInkDocument[]>([]);
  const redoStack = useRef<PageInkDocument[]>([]);
  /** The ink before an eraser drag: one undo step for the whole gesture. */
  const eraserStart = useRef<PageInkDocument | null>(null);
  /** True only while PageInk itself made the editor non-editable. */
  const tookEditable = useRef(false);

  useEffect(() => {
    savePenPref(window.localStorage, pen);
  }, [pen]);

  const pickRecentColor = useCallback((color: string) => {
    setPen((current) => ({ ...current, color, recent: addRecentPenColor(current.recent, color) }));
  }, []);
  // A picker drag previews every step; only the committed `change` adds a recent colour.
  const previewCustomColor = useCallback((value: string) => {
    const color = normalizePenHex(value);
    if (!color) return;
    setPen((current) => ({ ...current, color }));
  }, []);
  const commitCustomColor = useCallback((value: string) => {
    const color = normalizePenHex(value);
    if (!color) return;
    setPen((current) => ({ ...current, color, recent: addRecentPenColor(current.recent, color) }));
  }, []);

  useEffect(() => {
    if (inkPathFn || (ink.strokes.length === 0 && mode === "off")) return;
    let cancelled = false;
    void import("../board/ink.js").then((module) => {
      if (!cancelled) setInkPathFn(() => module.inkPath);
    });
    return () => {
      cancelled = true;
    };
  }, [ink.strokes.length, mode, inkPathFn]);

  /**
   * Write what is pending. `dirty` clears only after the server confirms, so a
   * failed save is retried on the next change or flush and shows in the toolbar.
   */
  const persist = useCallback(async (): Promise<boolean> => {
    if (saveTimer.current !== null) {
      window.clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (!dirty.current) return true;
    const id = pageIdRef.current;
    const snapshot = inkRef.current;
    try {
      await api.saveInk(id, snapshot);
      // A change made while the PUT was in flight stays dirty.
      if (inkRef.current === snapshot && pageIdRef.current === id) dirty.current = false;
      failedRef.current = false;
      setFailed(false);
      return true;
    } catch {
      failedRef.current = true;
      setFailed(true);
      return false;
    }
  }, []);

  const queueSave = useCallback(() => {
    dirty.current = true;
    if (saveTimer.current !== null) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null;
      void persist();
    }, 400);
  }, [persist]);

  const applyInk = useCallback(
    (next: PageInkDocument) => {
      inkRef.current = next;
      setInk(next);
      queueSave();
    },
    [queueSave],
  );

  /** A user action in pen mode: remember the previous document for ink undo. */
  const update = useCallback(
    (next: PageInkDocument) => {
      pushCapped(undoStack.current, inkRef.current);
      redoStack.current = [];
      applyInk(next);
    },
    [applyInk],
  );

  const undoInk = useCallback(() => {
    const previous = undoStack.current.pop();
    if (!previous) return;
    pushCapped(redoStack.current, inkRef.current);
    applyInk(previous);
  }, [applyInk]);

  const redoInk = useCallback(() => {
    const next = redoStack.current.pop();
    if (!next) return;
    pushCapped(undoStack.current, inkRef.current);
    applyInk(next);
  }, [applyInk]);

  // Load the page's strokes; a missing or corrupt sidecar is just "no ink".
  // A rename keeps this component mounted with a new pageId: save pending
  // strokes to the new id first (the server already carried the sidecar).
  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    undoStack.current = [];
    redoStack.current = [];
    eraserStart.current = null;
    const load = async () => {
      if (dirty.current) await persist();
      const doc = await api.ink(pageId).catch(() => emptyPageInk());
      if (cancelled) return;
      inkRef.current = doc;
      setInk(doc);
      setLoaded(true);
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [pageId, persist]);

  // #fw5rrgsd: History restored the drawings; show them at once, without a page reload.
  useEffect(() => {
    const onInkRestored = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail;
      if (detail?.id !== pageId) return;
      void api
        .ink(pageId)
        .then((doc) => {
          if (pageIdRef.current !== pageId) return;
          inkRef.current = doc;
          setInk(doc);
          undoStack.current = [];
          redoStack.current = [];
          dirty.current = false;
        })
        .catch(() => undefined);
    };
    window.addEventListener("gumply:ink-restored", onInkRestored);
    return () => window.removeEventListener("gumply:ink-restored", onInkRestored);
  }, [pageId]);

  // Where the blocks strokes belong to are right now: block anchoring moves a
  // stroke when its block moves (an edit above it, a resize).
  const measureBlocks = useCallback(() => {
    const current = editor;
    const layer = layerRef.current;
    if (!current || !layer) return;
    // Only a page with block-anchored ink pays for laying out its blocks.
    if (!inkRef.current.strokes.some((stroke) => stroke.range?.blockIndex !== undefined)) return;
    const layerRect = layer.getBoundingClientRect();
    const doc = current.state.doc;
    // #eps9wgvi: each stroke's block is found from the document (no layout) and only those blocks
    // are measured, not every block on each update (a forced layout of the whole page per key).
    const indices = new Map<string, number>();
    for (const stroke of inkRef.current.strokes) {
      const index = matchBlockIndexInDoc(doc, stroke.range);
      if (index !== null) indices.set(stroke.id, index);
    }
    const starts = startsOfChildren(doc, new Set(indices.values()));
    const measured = new Map<number, InkBlock | null>();
    const measure = (index: number): InkBlock | null => {
      if (measured.has(index)) return measured.get(index) ?? null;
      let dom: Node | null = null;
      try {
        dom = current.view.nodeDOM(starts.get(index) ?? 0);
      } catch {
        dom = null;
      }
      let block: InkBlock | null = null;
      if (dom instanceof HTMLElement && !dom.classList.contains(WINDOW_PLACEHOLDER_CLASS)) {
        const rect = dom.getBoundingClientRect();
        // The saved anchor caps block text at 200: compare the same thing.
        block = { left: rect.left - layerRect.left, top: rect.top - layerRect.top, text: anchorText(doc.child(index)) };
      }
      measured.set(index, block);
      return block;
    };
    const next = new Map<string, InkBlock>();
    const unmeasured = new Set<string>();
    for (const [id, index] of indices) {
      const block = measure(index);
      if (block) next.set(id, block);
      else unmeasured.add(id);
    }
    // #4ynb2s8t: a placeholder block has no layout to measure; keep its last known
    // position (or leave it unanchored) instead of placing ink from placeholder height.
    setStrokeBlocks((previous) => {
      const merged = new Map(previous);
      for (const id of [...merged.keys()]) if (!indices.has(id)) merged.delete(id);
      for (const [id, block] of next) merged.set(id, block);
      return sameStrokeBlocks(previous, merged) ? previous : merged;
    });

    // Text-range strokes follow their first character's line box.
    const deltas = new Map<string, [number, number]>();
    for (const stroke of inkRef.current.strokes) {
      const range = stroke.range;
      if (!range || range.from === undefined || range.to === undefined || range.charX === undefined || range.charY === undefined) continue;
      const index = indices.get(stroke.id);
      if (index === undefined || unmeasured.has(stroke.id)) continue;
      try {
        const start = starts.get(index) ?? startOfChild(doc, index);
        const coords = current.view.coordsAtPos(pmPosForOffset(doc, start, range.from));
        deltas.set(stroke.id, [round(coords.left - layerRect.left - range.charX), round(coords.top - layerRect.top - range.charY)]);
      } catch {
        // A range the document no longer has: the block/absolute fallback handles it.
      }
    }
    setRangeDeltas((previous) => (sameDeltas(previous, deltas) ? previous : deltas));
  }, [editor]);

  const scheduleMeasure = useCallback(() => {
    if (measureFrame.current !== null) return;
    measureFrame.current = window.requestAnimationFrame(() => {
      measureFrame.current = null;
      measureBlocks();
    });
  }, [measureBlocks]);

  useEffect(() => {
    measureBlocks();
    const onResize = () => scheduleMeasure();
    window.addEventListener("resize", onResize);
    const observer = editor ? new ResizeObserver(onResize) : null;
    if (editor && observer) observer.observe(editor.view.dom);
    editor?.on("update", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      if (measureFrame.current !== null) {
        window.cancelAnimationFrame(measureFrame.current);
        measureFrame.current = null;
      }
      observer?.disconnect();
      editor?.off("update", onResize);
    };
  }, [editor, measureBlocks, scheduleMeasure]);

  // The ink arrives after the first measure: re-measure once it is loaded, so
  // anchored strokes settle into their blocks before the user touches the page.
  useEffect(() => {
    if (loaded) scheduleMeasure();
  }, [ink, loaded, scheduleMeasure]);

  // Text ranges follow ProseMirror's own mapping on every change (no hand-rolled
  // offset shifting): split/merge come from the mapping, then clamp to the block.
  useEffect(() => {
    if (!editor) return;
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged) return;
      let changed = false;
      for (const stroke of inkRef.current.strokes) {
        const range = stroke.range;
        if (!range || range.from === undefined || range.to === undefined) continue;
        const mapped = remapRange(transaction.before, transaction.doc, transaction.mapping, range);
        if (!mapped) continue;
        // Deleting a whole paragraph first empties it: don't re-anchor the stroke
        // to that empty block, nor to the unrelated block a later merge lands it
        // on. Keep its last good anchor (the stroke stays where it was, clearly
        // orphaned); undoing the delete restores the block and realigns it.
        if (range.blockText !== undefined && range.blockText !== "" && (mapped.blockText ?? "") === "") continue;
        if (mapped.blockIndex !== range.blockIndex) {
          // A different block is fine when the stroke's words moved with it (a
          // split, a join, text inserted above); not when they were deleted.
          const sameWords = range.text !== undefined ? mapped.text === range.text : mapped.blockText === range.blockText;
          if (!sameWords) continue;
        }
        const next = { ...range, ...mapped };
        if (mapped.from === undefined) {
          delete next.from;
          delete next.to;
          delete next.text;
          delete next.charX;
          delete next.charY;
        }
        if (JSON.stringify(next) !== JSON.stringify(range)) {
          // Deliberately in place: ink undo snapshots share the stroke objects, so an
          // ink undo restores the current ranges too. Don't copy here.
          stroke.range = next;
          changed = true;
        }
      }
      if (changed) queueSave();
    };
    editor.on("transaction", onTransaction);
    return () => {
      editor.off("transaction", onTransaction);
    };
  }, [editor, queueSave]);

  // Save whatever is pending when the page changes or the editor closes.
  useEffect(
    () => () => {
      void persist();
    },
    [persist],
  );

  // Never lose a stroke to a reload or a closed tab: keepalive on the way out,
  // and the registry asks before leaving with unsaved ink.
  useEffect(() => {
    if (readOnly) return;
    return registerSaver({
      kind: "ink",
      isDirty: () => dirty.current || failedRef.current,
      hasFailed: () => failedRef.current,
      flush: async () => {
        await persist();
      },
      flushOnExit: () => {
        if (!dirty.current) return true;
        const request = api.saveInkOnExit(pageIdRef.current, inkRef.current);
        if (!request) return false;
        dirty.current = false;
        return true;
      },
    });
  }, [persist, readOnly]);

  // Drawing takes the caret and keyboard away from the text; leaving gives them
  // back — but only when PageInk was the one that took them.
  useEffect(() => {
    if (!editor || readOnly || editor.isDestroyed) return;
    if (mode === "off") {
      if (tookEditable.current) {
        editor.setEditable(true, false);
        tookEditable.current = false;
      }
      return;
    }
    editor.setEditable(false, false);
    tookEditable.current = true;
    editor.commands.blur();
    return () => {
      if (tookEditable.current && !editor.isDestroyed) {
        editor.setEditable(true, false);
        tookEditable.current = false;
      }
    };
  }, [editor, mode, readOnly]);

  // P toggles the pen, E the eraser and Escape leaves, but only from the page
  // body (or its chrome): never while typing, in the sidebar, or in an open
  // menu/dialog.
  useEffect(() => {
    if (readOnly) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      const inScope = target === document.body || (target instanceof Element && target.closest(".editor-host") !== null);
      if (!inScope) return;
      // An embedded board owns its own keys (its P, its undo): don't take them.
      if (target instanceof Element && target.closest('[data-testid="board"]') !== null) return;
      // Pen mode has its own undo: strokes and erases, never ProseMirror's text history.
      if (mode !== "off" && (event.metaKey || event.ctrlKey) && !event.altKey) {
        const key = layoutKey(event);
        if (key === "z") {
          event.preventDefault();
          if (event.shiftKey) redoInk();
          else undoInk();
          return;
        }
        if (key === "y") {
          event.preventDefault();
          redoInk();
          return;
        }
      }
      if (event.key === "Escape") {
        if (mode === "off") return;
        event.preventDefault();
        setMode("off");
        liveRef.current = null;
        setLive(null);
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(target)) return;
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
  }, [mode, readOnly, undoInk, redoInk]);

  useEffect(() => {
    if (mode === "off" && live) {
      liveRef.current = null;
      setLive(null);
    }
    if (mode !== "shape" && shapeDraftRef.current !== null) {
      shapeDraftRef.current = null;
      setShapeDraft(null);
    }
    // Leaving the eraser (or the page) ends its gesture, keeping one undo step.
    const start = eraserStart.current;
    if (start !== null) {
      eraserStart.current = null;
      if (inkRef.current !== start) {
        pushCapped(undoStack.current, start);
        redoStack.current = [];
      }
    }
  }, [mode, live]);

  const drawable = !readOnly && loaded;

  const localPoint = (event: ReactPointerEvent): PageInkPoint => {
    const rect = layerRef.current?.getBoundingClientRect();
    const pressure = event.pressure > 0 ? event.pressure : 0.5;
    return [round(event.clientX - (rect?.left ?? 0)), round(event.clientY - (rect?.top ?? 0)), pressure];
  };

  const eraseAt = (point: PageInkPoint, record = true): void => {
    const [x, y] = point;
    const hits = inkRef.current.strokes.filter((stroke) => {
      const [dx, dy] = rangeDeltas.get(stroke.id) ?? anchorDelta(stroke.range, strokeBlocks.get(stroke.id) ?? null);
      if (stroke.kind === "shape" && stroke.shape && PAGE_SHAPE_SET.has(stroke.shape)) return shapeHit(stroke, x, y, dx, dy);
      return stroke.points.some(([px, py]) => Math.hypot(px + dx - x, py + dy - y) <= stroke.width / 2 + 5);
    });
    if (hits.length === 0) return;
    const gone = new Set(hits.map((stroke) => stroke.id));
    const next = { ...inkRef.current, strokes: inkRef.current.strokes.filter((stroke) => !gone.has(stroke.id)) };
    if (record) update(next);
    else applyInk(next);
  };

  /** The drag's end: square for box shapes, 45° steps for a line/arrow under Shift. */
  const dragEnd = (draft: { start: PageInkPoint; current: PageInkPoint; shift: boolean }): PageInkPoint => {
    const x1 = draft.start[0];
    const y1 = draft.start[1];
    let x2 = draft.current[0];
    let y2 = draft.current[1];
    if (!draft.shift) return [x2, y2];
    if (shapeKind === "line" || shapeKind === "arrow") {
      const length = Math.hypot(x2 - x1, y2 - y1);
      const angle = Math.round(Math.atan2(y2 - y1, x2 - x1) / (Math.PI / 4)) * (Math.PI / 4);
      return [x1 + Math.cos(angle) * length, y1 + Math.sin(angle) * length];
    }
    const size = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1));
    x2 = x1 + (x2 >= x1 ? size : -size);
    y2 = y1 + (y2 >= y1 ? size : -size);
    return [x2, y2];
  };

  const shapeBounds = (draft: { start: PageInkPoint; current: PageInkPoint; shift: boolean }): PageInkRect => {
    const [x1, y1] = draft.start;
    const [x2, y2] = dragEnd(draft);
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!drawable || mode === "off" || event.button !== 0) return;
    event.preventDefault();
    const point = localPoint(event);
    if (mode === "eraser") {
      // One snapshot for the whole drag, not one per touched stroke.
      event.currentTarget.setPointerCapture(event.pointerId);
      eraserStart.current = inkRef.current;
      eraseAt(point, false);
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    if (mode === "shape") {
      const draft = { start: point, current: point, shift: event.shiftKey };
      shapeDraftRef.current = draft;
      setShapeDraft(draft);
      return;
    }
    liveRef.current = [point];
    setLive([point]);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!drawable || mode === "off") return;
    if (mode === "eraser") {
      if (event.buttons === 1) eraseAt(localPoint(event), false);
      return;
    }
    if (mode === "shape") {
      const draft = shapeDraftRef.current;
      if (!draft) return;
      const next = { start: draft.start, current: localPoint(event), shift: event.shiftKey };
      shapeDraftRef.current = next;
      setShapeDraft(next);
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

  /** The top-level block at a point in the layer, with its current top-left. */
  const rangeAtPoint = (clientX: number, clientY: number): PageInkRange | undefined => {
    const current = editor;
    const layer = layerRef.current;
    if (!current || !layer) return undefined;
    const doc = current.state.doc;
    const layerRect = layer.getBoundingClientRect();
    // Underlines sit below the line box: probe a little above first, so a point
    // in the gap under a line (or dipping into the next line's box) still finds
    // the block above it, not the one after it.
    for (const dy of [-4, -8, -12, -16, -20, 0, 8, 16]) {
      const at = current.view.posAtCoords({ left: clientX, top: clientY + dy });
      if (!at) continue;
      // The top-level block, not a list item: measureBlocks measures top-level children.
      const index = topLevelIndex(doc, at.pos);
      if (index === null) continue;
      const start = startOfChild(doc, index);
      const dom = current.view.nodeDOM(start);
      if (!(dom instanceof HTMLElement)) continue;
      const rect = dom.getBoundingClientRect();
      return {
        blockIndex: index,
        blockText: (doc.child(index).textContent ?? "").slice(0, 200),
        anchorX: round(rect.left - layerRect.left),
        anchorY: round(rect.top - layerRect.top),
      };
    }
    return undefined;
  };

  /**
   * Every top-level block's **text line** boxes, in the ink layer's coordinates.
   * Read the block's text nodes, not a range over the block element: for a list,
   * a quote or a callout the element also returns its `<li>`/`<p>` boxes, whose
   * middle is another line and would win over the last line's word.
   */
  const lineBoxesFor = (layerRect: DOMRect): InkLineBox[] => {
    const current = editor;
    if (!current) return [];
    const doc = current.state.doc;
    const out: InkLineBox[] = [];
    // One box per line: the inline pieces of a line (marks, links) share it.
    const seen = new Map<string, InkLineBox>();
    for (let index = 0; index < doc.childCount; index += 1) {
      const start = startOfChild(doc, index);
      let dom: Node | null = null;
      try {
        dom = current.view.nodeDOM(start);
      } catch {
        dom = null;
      }
      if (!(dom instanceof HTMLElement)) continue;
      const walker = document.createTreeWalker(dom, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.nodeValue?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of Array.from(range.getClientRects())) {
          if (rect.width <= 0 || rect.height <= 0) continue;
          const top = rect.top - layerRect.top;
          const bottom = rect.bottom - layerRect.top;
          const key = `${index}:${Math.round(top)}:${Math.round(bottom)}`;
          if (seen.has(key)) continue;
          const line = { top, bottom, blockIndex: index };
          seen.set(key, line);
          out.push(line);
        }
      }
    }
    out.sort((a, b) => a.top - b.top);
    return out;
  };

  /** A block's anchor from its current box, the fields `rangeAtPoint` records. */
  const blockAnchorOf = (index: number, layerRect: DOMRect): PageInkRange | undefined => {
    const current = editor;
    if (!current) return undefined;
    const doc = current.state.doc;
    const start = startOfChild(doc, index);
    let dom: Node | null = null;
    try {
      dom = current.view.nodeDOM(start);
    } catch {
      dom = null;
    }
    if (!(dom instanceof HTMLElement)) return undefined;
    const rect = dom.getBoundingClientRect();
    return {
      blockIndex: index,
      blockText: (doc.child(index).textContent ?? "").slice(0, 200),
      anchorX: round(rect.left - layerRect.left),
      anchorY: round(rect.top - layerRect.top),
    };
  };

  /**
   * The character range a stroke covers on the line it was chosen to mark: the
   * points are read inside that line box, so an underline below the glyphs
   * still lands on the word above (never the line its exact y dips into).
   */
  const wordRangeOnLine = (points: readonly PageInkPoint[], layerRect: DOMRect, line: InkLineBox): Partial<PageInkRange> | null => {
    const current = editor;
    if (!current) return null;
    const doc = current.state.doc;
    const blockIndex = line.blockIndex;
    const start = startOfChild(doc, blockIndex);
    const node = doc.child(blockIndex);
    const text = node.textContent ?? "";
    let dom: Node | null = null;
    try {
      dom = current.view.nodeDOM(start);
    } catch {
      dom = null;
    }
    if (!(dom instanceof HTMLElement)) return null;
    const blockRect = dom.getBoundingClientRect();
    // Read at the line's middle: inside the glyphs, wherever the stroke was drawn.
    const lineY = Math.max(blockRect.top + 1, Math.min(layerRect.top + (line.top + line.bottom) / 2, blockRect.bottom - 1));
    let minX = 0;
    let maxX = 0;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let index = 0; index < points.length; index += 1) {
      const [x, y] = points[index] ?? [0, 0];
      if (x < (points[minX]?.[0] ?? 0)) minX = index;
      if (x > (points[maxX]?.[0] ?? 0)) maxX = index;
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    // Sample long strokes, keep the ends and x extremes, and ignore the top and
    // bottom of a circle: only the band through its middle marks the word.
    const centerY = (minY + maxY) / 2;
    const band = Math.max(4, (maxY - minY) / 4);
    const step = Math.max(1, Math.floor(points.length / 24));
    const sampled: PageInkPoint[] = [];
    for (let index = 0; index < points.length; index += 1) {
      const point = points[index];
      if (!point) continue;
      const extreme = index === 0 || index === points.length - 1 || index === minX || index === maxX;
      if (!extreme && Math.abs(point[1] - centerY) > band) continue;
      if (extreme || index % step === 0) sampled.push(point);
    }
    let from = Infinity;
    let to = -Infinity;
    for (const point of sampled) {
      const x = Math.max(blockRect.left + 1, Math.min(layerRect.left + point[0], blockRect.right - 1));
      const at = current.view.posAtCoords({ left: x, top: lineY });
      if (!at || topLevelIndex(doc, at.pos) !== blockIndex) continue;
      const offset = plainOffsetOf(doc, start, at.pos);
      from = Math.min(from, offset);
      to = Math.max(to, offset);
    }
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
    if (from >= text.length) return null;
    to = Math.min(to, text.length);
    try {
      const coords = current.view.coordsAtPos(pmPosForOffset(doc, start, from));
      return {
        from,
        to,
        text: text.slice(from, to),
        charX: round(coords.left - layerRect.left),
        charY: round(coords.top - layerRect.top),
      };
    } catch {
      return null;
    }
  };

  /** The character range a finished stroke covers, when it stays inside one block. */
  const textRangeFor = (points: readonly PageInkPoint[], layerRect: DOMRect, blockIndex: number): Partial<PageInkRange> | null => {
    const current = editor;
    if (!current) return null;
    const doc = current.state.doc;
    const start = startOfChild(doc, blockIndex);
    const node = doc.child(blockIndex);
    const dom = current.view.nodeDOM(start);
    if (!(dom instanceof HTMLElement)) return null;
    // Underlines sit below the line box: probe each point a little above its
    // y as well, and accept only a line box near the point (so a circle's
    // extreme points don't pull in another line).
    const blockRect = dom.getBoundingClientRect();
    const text = node.textContent ?? "";
    let minX = 0;
    let maxX = 0;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let index = 0; index < points.length; index += 1) {
      const [x, y] = points[index] ?? [0, 0];
      if (x < (points[minX]?.[0] ?? 0)) minX = index;
      if (x > (points[maxX]?.[0] ?? 0)) maxX = index;
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    // Decide by shape, not a fixed height: a slightly wavy underline is still
    // flat. Flat strokes prefer the line just above; a shape gets its exact hit.
    const strokeWidth = Math.abs((points[maxX]?.[0] ?? 0) - (points[minX]?.[0] ?? 0));
    const flat = maxY - minY < Math.max(6, strokeWidth / 4);
    const nudges = flat ? [-6, -12, 0, 6] : [0, -6, -12, 6];
    const probe = (point: PageInkPoint): number | null => {
      const x = Math.max(blockRect.left + 1, Math.min(layerRect.left + point[0], blockRect.right - 1));
      const pointY = layerRect.top + point[1];
      for (const dy of nudges) {
        const y = Math.max(blockRect.top + 1, Math.min(pointY + dy, blockRect.bottom - 1));
        const at = current.view.posAtCoords({ left: x, top: y });
        if (!at || topLevelIndex(doc, at.pos) !== blockIndex) continue;
        if (plainOffsetOf(doc, start, at.pos) >= text.length) continue;
        try {
          const coords = current.view.coordsAtPos(at.pos);
          if (pointY >= coords.top - 6 && pointY <= coords.bottom + 6) return at.pos;
        } catch {
          // A position the view can't show: try the next nudge.
        }
      }
      return null;
    };
    // Sample long strokes, keep the ends and x extremes, and ignore the top and
    // bottom of a circle: only the band through its middle marks the word.
    const centerY = (minY + maxY) / 2;
    const band = Math.max(4, (maxY - minY) / 4);
    const step = Math.max(1, Math.floor(points.length / 24));
    const sampled: PageInkPoint[] = [];
    for (let index = 0; index < points.length; index += 1) {
      const point = points[index];
      if (!point) continue;
      const extreme = index === 0 || index === points.length - 1 || index === minX || index === maxX;
      if (!extreme && Math.abs(point[1] - centerY) > band) continue;
      if (extreme || index % step === 0) sampled.push(point);
    }
    let from = Infinity;
    let to = -Infinity;
    if (flat) {
      // A flat stroke marks one line. A strike sits on its middle; an underline
      // sits below the glyphs, so aim ~10 px above the middle unless the exact
      // middle already hits this block's line box.
      const strokeCentreY = layerRect.top + (minY + maxY) / 2;
      const clampY = (y: number) => Math.max(blockRect.top + 1, Math.min(y, blockRect.bottom - 1));
      let lineY = clampY(strokeCentreY - 10);
      const middle = sampled[Math.floor(sampled.length / 2)];
      if (middle) {
        const x = Math.max(blockRect.left + 1, Math.min(layerRect.left + middle[0], blockRect.right - 1));
        const at = current.view.posAtCoords({ left: x, top: clampY(strokeCentreY) });
        if (at && topLevelIndex(doc, at.pos) === blockIndex) {
          try {
            const coords = current.view.coordsAtPos(at.pos);
            if (strokeCentreY >= coords.top - 2 && strokeCentreY <= coords.bottom + 2) lineY = clampY(strokeCentreY);
          } catch {
            // Keep the underline aim.
          }
        }
      }
      for (const point of sampled) {
        const x = Math.max(blockRect.left + 1, Math.min(layerRect.left + point[0], blockRect.right - 1));
        const at = current.view.posAtCoords({ left: x, top: lineY });
        if (!at || topLevelIndex(doc, at.pos) !== blockIndex) continue;
        const offset = plainOffsetOf(doc, start, at.pos);
        from = Math.min(from, offset);
        to = Math.max(to, offset);
      }
    } else {
      for (const point of sampled) {
        const pos = probe(point);
        if (pos === null) continue;
        const offset = plainOffsetOf(doc, start, pos);
        from = Math.min(from, offset);
        to = Math.max(to, offset);
      }
    }
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
    if (from >= text.length) return null;
    to = Math.min(to, text.length);
    try {
      const coords = current.view.coordsAtPos(pmPosForOffset(doc, start, from));
      return {
        from,
        to,
        text: text.slice(from, to),
        charX: round(coords.left - layerRect.left),
        charY: round(coords.top - layerRect.top),
      };
    } catch {
      return null;
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (eraserStart.current !== null) {
      const start = eraserStart.current;
      eraserStart.current = null;
      if (inkRef.current !== start) {
        pushCapped(undoStack.current, start);
        redoStack.current = [];
      }
      return;
    }
    if (shapeDraftRef.current !== null) {
      const draft = shapeDraftRef.current;
      shapeDraftRef.current = null;
      setShapeDraft(null);
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      const end = dragEnd(draft);
      let points: PageInkPoint[];
      let rect: PageInkRect;
      if (shapeKind === "line" || shapeKind === "arrow") {
        if (Math.hypot(end[0] - draft.start[0], end[1] - draft.start[1]) < 3) return;
        points = shapeKind === "line" ? pageInkLineOutline(draft.start, end) : pageInkArrowOutline(draft.start, end, pen.width);
        rect = pageInkOutlineBounds(points);
      } else {
        rect = shapeBounds(draft);
        if (rect.width < 3 || rect.height < 3) return;
        points = pageInkShapeOutline(shapeKind, rect);
      }
      const layer = layerRef.current;
      let range: PageInkRange | undefined;
      if (layer) {
        const layerRect = layer.getBoundingClientRect();
        range = rangeAtPoint(layerRect.left + rect.x + rect.width / 2, layerRect.top + rect.y + rect.height / 2);
      }
      const stroke: PageInkStroke = {
        id: strokeId(),
        width: pen.width,
        points,
        kind: "shape",
        shape: shapeKind,
        rect,
        ...(fill && shapeKind !== "line" ? { fill: true } : {}),
        ...(range ? { range } : {}),
        ...(pen.color ? { color: pen.color } : {}),
      };
      update({ ...inkRef.current, strokes: [...inkRef.current.strokes, stroke] });
      return;
    }
    const points = liveRef.current;
    if (!points) return;
    // Anchor at the stroke's centre, not the pointer-up point (which may be in
    // the gap below the block). Choose the marked word line first: an underline
    // under a word belongs to that word's line even when its y dips into the
    // line box after it (finding 3).
    const layer = layerRef.current;
    const current = editor;
    let range: PageInkRange | undefined;
    if (layer && current) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [x, y] of points) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      const layerRect = layer.getBoundingClientRect();
      const doc = current.state.doc;
      // The block the stroke started in, as a tie-break for the line choice.
      const first = points[0];
      const startAt = first ? current.view.posAtCoords({ left: layerRect.left + first[0], top: layerRect.top + first[1] }) : null;
      const preferred = startAt ? topLevelIndex(doc, startAt.pos) : null;
      const lines = lineBoxesFor(layerRect);
      const lineIndex = anchorLineIndex(lines, { top: minY, bottom: maxY }, preferred);
      const line = lineIndex === null ? undefined : lines[lineIndex];
      if (line) {
        range = blockAnchorOf(line.blockIndex, layerRect);
        const textRange = wordRangeOnLine(points, layerRect, line);
        if (range && textRange) Object.assign(range, textRange);
      } else {
        range = rangeAtPoint(layerRect.left + (minX + maxX) / 2, layerRect.top + (minY + maxY) / 2);
        if (range && range.blockIndex !== undefined) {
          const textRange = textRangeFor(points, layerRect, range.blockIndex);
          if (textRange) Object.assign(range, textRange);
        }
      }
    }
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    liveRef.current = null;
    setLive(null);
    if (points.length < 2) return;
    const stroke: PageInkStroke = {
      id: strokeId(),
      width: pen.width,
      points,
      ...(range ? { range } : {}),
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
              aria-keyshortcuts="P"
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
              aria-keyshortcuts="E"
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
            <button
              type="button"
              className={`page-ink-button${mode === "shape" ? " is-active" : ""}`}
              aria-label={t("page.ink.shapes")}
              aria-pressed={mode === "shape"}
              data-tooltip={t("page.ink.shapes")}
              data-testid="page-ink-shape-tool"
              onClick={() => setMode((current) => (current === "shape" ? "off" : "shape"))}
            >
              <BoardIcon name="shape" size={16} />
            </button>
            {mode === "shape" ? (
              <div className="page-ink-shape-menu" role="group" aria-label={t("page.ink.shapes")} data-testid="page-ink-shape-menu">
                {PAGE_SHAPES.map((item) => (
                  <button
                    key={item.shape}
                    type="button"
                    className={`page-ink-button${shapeKind === item.shape ? " is-active" : ""}`}
                    aria-label={t(item.labelKey)}
                    aria-pressed={shapeKind === item.shape}
                    data-tooltip={t(item.labelKey)}
                    data-testid={`page-ink-shape-${item.shape}`}
                    onClick={() => setShapeKind(item.shape)}
                  >
                    <BoardIcon name={item.icon} size={16} />
                  </button>
                ))}
                <button
                  type="button"
                  className={`page-ink-button page-ink-fill${fill ? " is-active" : ""}`}
                  aria-label={t("page.ink.fill")}
                  aria-pressed={fill}
                  data-tooltip={t("page.ink.fill")}
                  data-testid="page-ink-fill"
                  onClick={() => setFill((current) => !current)}
                >
                  <BoardIcon name="fill" size={16} />
                </button>
              </div>
            ) : null}
            {failed ? (
              <span className="page-ink-error" role="status" data-testid="page-ink-save-error">
                {t("page.ink.saveFailed")}
              </span>
            ) : null}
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
                      data-tooltip={entry.value === undefined ? t("board.pen.defaultInk") : entry.label}
                      aria-pressed={pen.color === entry.value}
                      data-testid={`page-ink-color-${entry.value ?? "default"}`}
                      onClick={() => setPen((current) => ({ ...current, color: entry.value }))}
                    />
                  ))}
                  {pen.recent.length > 0 ? (
                    <div className="page-ink-recent" role="group" aria-label={t("board.pen.recent")}>
                      {pen.recent.map((hex) => (
                        <button
                          key={hex}
                          type="button"
                          className={`page-ink-swatch${pen.color === hex ? " is-active" : ""}`}
                          style={{ background: inkColor(hex) }}
                          aria-label={t("board.pen.customValue", { color: hex })}
                          data-tooltip={t("board.pen.customValue", { color: hex })}
                          aria-pressed={pen.color === hex}
                          data-testid={`page-ink-color-${hex}`}
                          onClick={() => pickRecentColor(hex)}
                        />
                      ))}
                    </div>
                  ) : null}
                  <CustomColorSwatch
                    value={pen.color}
                    label={t("board.pen.custom")}
                    onPreview={previewCustomColor}
                    onCommit={commitCustomColor}
                    testId="page-ink-custom"
                    className="page-ink-swatch page-ink-custom"
                  />
                </div>
                <div className="page-ink-widths" role="group" aria-label={t("board.pen.width")}>
                  {PEN_WIDTHS.map((width) => (
                    <button
                      key={width}
                      type="button"
                      className={`page-ink-width${pen.width === width ? " is-active" : ""}`}
                      aria-label={t(PEN_WIDTH_KEYS[width])}
                      data-tooltip={t(PEN_WIDTH_KEYS[width])}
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
        className={`page-ink-layer${!readOnly && mode !== "off" ? " is-active" : ""}${!readOnly && mode === "eraser" ? " is-eraser" : ""}`}
        data-testid="page-ink-layer"
        data-loaded={loaded ? "true" : "false"}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <svg className="page-ink-svg" width="100%" height="100%" aria-hidden="true">
          {ink.strokes.map((stroke) => {
            const [dx, dy] = rangeDeltas.get(stroke.id) ?? anchorDelta(stroke.range, strokeBlocks.get(stroke.id) ?? null);
            const transform = dx === 0 && dy === 0 ? undefined : `translate(${dx} ${dy})`;
            if (stroke.kind === "shape" && stroke.shape && PAGE_SHAPE_SET.has(stroke.shape)) {
              const color = inkColor(stroke.color);
              const points = shapePoints(stroke.points, dx, dy);
              const common = {
                stroke: color,
                strokeWidth: stroke.width,
                strokeLinecap: "round" as const,
                strokeLinejoin: "round" as const,
                "data-testid": "page-ink-shape",
                "data-shape": stroke.shape,
                className: `page-ink-shape${inkHexClass(stroke.color)}`,
                "data-color": stroke.color ?? "default",
              };
              return (
                <g key={stroke.id}>
                  {stroke.shape === "line" ? (
                    <polyline points={points} fill="none" {...common} />
                  ) : (
                    <polygon
                      points={points}
                      fill={stroke.fill ? color : "none"}
                      fillOpacity={stroke.fill ? 0.22 : undefined}
                      {...common}
                    />
                  )}
                </g>
              );
            }
            return (
              <g key={stroke.id} transform={transform}>
                <path
                  d={paths.get(stroke.id) ?? ""}
                  fill={inkColor(stroke.color)}
                  className={`page-ink-stroke${inkHexClass(stroke.color)}`}
                  data-testid="page-ink-stroke"
                  data-color={stroke.color ?? "default"}
                />
              </g>
            );
          })}
          {shapeDraft ? (() => {
            const end = dragEnd(shapeDraft);
            const points =
              shapeKind === "line" || shapeKind === "arrow"
                ? shapePoints(shapeKind === "line" ? pageInkLineOutline(shapeDraft.start, end) : pageInkArrowOutline(shapeDraft.start, end, pen.width))
                : shapePoints(pageInkShapeOutline(shapeKind, shapeBounds(shapeDraft)));
            const color = inkColor(pen.color);
            const common = { stroke: color, strokeWidth: pen.width, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
            const liveClass = `page-ink-live${inkHexClass(pen.color)}`;
            return shapeKind === "line" ? (
              <polyline points={points} fill="none" className={liveClass} {...common} />
            ) : (
              <polygon points={points} fill={fill ? color : "none"} fillOpacity={fill ? 0.22 : undefined} className={liveClass} {...common} />
            );
          })() : null}
          {live && live.length > 1 && inkPathFn ? (
            <path
              d={inkPathFn(live, pen.width, false)}
              fill={inkColor(pen.color)}
              className={`page-ink-live${inkHexClass(pen.color)}`}
            />
          ) : null}
        </svg>
      </div>
    </>
  );
}
