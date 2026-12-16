import { DOMSerializer, type Node as PMNode, type Schema } from "prosemirror-model";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet, type DecorationSource, type EditorView, type NodeView, type NodeViewConstructor } from "prosemirror-view";
import { WINDOW_INITIAL_BLOCKS, WINDOW_MARGIN_BLOCKS, WINDOW_THRESHOLD_BLOCKS } from "./config.js";
import { BlockHeightCache } from "./height-cache.js";
import { createPlaceholderNodeView, placeholderHeight } from "./placeholder.js";

export interface WindowState {
  active: boolean;
  from: number;
  to: number;
  pinFrom: number;
  pinTo: number;
  revision: number;
  width: number;
  changed: number[];
}

export const windowKey = new PluginKey<WindowState>("gumplyWindowing");

export const WINDOW_PLACEHOLDER_CLASS = "gumply-window-placeholder";

export interface WindowMeta {
  from?: number;
  to?: number;
  revision?: number;
  refresh?: boolean;
  width?: number;
}

type NodeViewFactory = NodeViewConstructor;

export interface WindowPluginOptions {
  cache?: BlockHeightCache;
}

function clampRange(doc: PMNode, from: number, to: number): { from: number; to: number } {
  const count = doc.childCount;
  const f = Math.max(0, Math.min(count, Math.floor(from)));
  const t = Math.max(f, Math.min(count, Math.floor(to)));
  return { from: f, to: t };
}

function initialState(doc: PMNode, selection: { from: number; to: number }): WindowState {
  const count = doc.childCount;
  const active = count >= WINDOW_THRESHOLD_BLOCKS;
  const to = active ? Math.min(count, WINDOW_MARGIN_BLOCKS + WINDOW_INITIAL_BLOCKS) : count;
  const pin = selectionRange(doc, selection);
  return { active, from: 0, to, pinFrom: pin.from, pinTo: pin.to, revision: 0, width: 0, changed: [] };
}

function topLevelIndexAt(doc: PMNode, pos: number): number {
  const safe = Math.max(0, Math.min(doc.content.size, pos));
  const $pos = doc.resolve(safe);
  if ($pos.depth > 0) return $pos.index(0);
  const after = doc.childAfter(safe);
  if (after.node) return after.index;
  const before = doc.childBefore(safe);
  return before.node ? before.index : Math.max(0, doc.childCount - 1);
}

function posOfIndex(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index && i < doc.childCount; i += 1) pos += doc.child(i).nodeSize;
  return pos;
}

function selectionRange(doc: PMNode, selection: { from: number; to: number }): { from: number; to: number } {
  if (doc.childCount === 0) return { from: 0, to: 0 };
  const fromIndex = topLevelIndexAt(doc, selection.from);
  const toIndex = topLevelIndexAt(doc, selection.to);
  return { from: fromIndex, to: Math.max(fromIndex, Math.min(doc.childCount - 1, toIndex)) };
}

function scrollParent(dom: HTMLElement): HTMLElement | Window {
  let el: HTMLElement | null = dom.parentElement;
  while (el) {
    const style = getComputedStyle(el);
    if (/(auto|scroll|overlay)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) return el;
    if (/(auto|scroll|overlay)/.test(style.overflowY)) return el;
    el = el.parentElement;
  }
  return window;
}

interface Anchor {
  index: number;
  top: number;
}

function viewportBounds(scroll: HTMLElement | Window): { top: number; bottom: number } {
  if (scroll === window) return { top: 0, bottom: window.innerHeight || document.documentElement.clientHeight || 800 };
  const rect = (scroll as HTMLElement).getBoundingClientRect();
  return { top: rect.top, bottom: rect.bottom };
}

function childRect(view: EditorView, index: number): DOMRect | null {
  if (index < 0 || index >= view.state.doc.childCount) return null;
  try {
    const node = view.nodeDOM(posOfIndex(view.state.doc, index));
    return node instanceof HTMLElement ? node.getBoundingClientRect() : null;
  } catch {
    return null;
  }
}

function childRectElement(view: EditorView, index: number): HTMLElement | null {
  if (index < 0 || index >= view.state.doc.childCount) return null;
  try {
    const node = view.nodeDOM(posOfIndex(view.state.doc, index));
    return node instanceof HTMLElement ? node : null;
  } catch {
    return null;
  }
}

function visibleIndexRange(view: EditorView, scroll: HTMLElement | Window): { first: number; last: number } | null {
  const count = view.state.doc.childCount;
  if (count === 0) return null;
  const { top, bottom } = viewportBounds(scroll);
  const limit = count;
  if (limit === 0) return null;
  let lo = 0;
  let hi = limit;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const rect = childRect(view, mid);
    if (rect && rect.bottom > top) hi = mid;
    else lo = mid + 1;
  }
  const first = lo;
  if (first >= limit) return null;
  lo = 0;
  hi = limit;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const rect = childRect(view, mid);
    if (rect && rect.top >= bottom) hi = mid;
    else lo = mid + 1;
  }
  const last = lo;
  if (last <= first) return null;
  return { first, last };
}

export function captureAnchor(view: EditorView, scroll: HTMLElement | Window): Anchor | null {
  const range = visibleIndexRange(view, scroll);
  if (!range) return null;
  const rect = childRect(view, range.first);
  if (!rect) return null;
  return { index: range.first, top: rect.top };
}

export function restoreAnchor(view: EditorView, scroll: HTMLElement | Window, anchor: Anchor): void {
  if (anchor.index >= view.state.doc.childCount) return;
  const rect = childRect(view, anchor.index);
  if (!rect) return;
  const delta = rect.top - anchor.top;
  if (Math.abs(delta) < 0.5) return;
  if (scroll === window) window.scrollBy(0, delta);
  else (scroll as HTMLElement).scrollTop += delta;
}

function setPendingAnchor(view: EditorView, anchor: Anchor | null): void {
  (view as unknown as { __gumplyWindowAnchor?: Anchor | null }).__gumplyWindowAnchor = anchor;
}

function takePendingAnchor(view: EditorView): Anchor | null {
  const holder = view as unknown as { __gumplyWindowAnchor?: Anchor | null };
  const anchor = holder.__gumplyWindowAnchor ?? null;
  holder.__gumplyWindowAnchor = null;
  return anchor;
}

interface ModeContext {
  view: EditorView;
  getPos: () => number | undefined;
}

function topLevelIndex(view: EditorView, getPos: () => number | undefined): number | null {
  const pos = getPos();
  if (typeof pos !== "number") return null;
  try {
    const $pos = view.state.doc.resolve(pos);
    if ($pos.depth !== 0) return null;
    return $pos.index(0);
  } catch {
    return null;
  }
}

function isPlaceholder(ctx: ModeContext): boolean {
  const state = windowKey.getState(ctx.view.state);
  if (!state?.active) return false;
  const index = topLevelIndex(ctx.view, ctx.getPos);
  if (index === null) return false;
  if (index >= state.from && index < state.to) return false;
  return index !== state.pinFrom && index !== state.pinTo;
}

function defaultNodeView(node: PMNode): NodeView {
  let current = node;
  const toDOM = current.type.spec.toDOM;
  const rendered = toDOM
    ? DOMSerializer.renderSpec(document, toDOM(current))
    : { dom: document.createElement("div"), contentDOM: document.createElement("div") };
  return {
    dom: rendered.dom,
    ...(rendered.contentDOM ? { contentDOM: rendered.contentDOM } : {}),
    update(next) {
      if (next.type !== current.type || !next.sameMarkup(current)) return false;
      current = next;
      return true;
    },
  };
}

function makeRealNodeView(
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
  decorations: readonly Decoration[],
  innerDecorations: DecorationSource,
  original: NodeViewFactory | undefined,
  cache: BlockHeightCache,
): NodeView | undefined {
  const inner = original ? original(node, view, getPos, decorations, innerDecorations) : undefined;
  const base: NodeView = inner ?? defaultNodeView(node);
  let current = node;
  const dom = base.dom;
  const rememberHeight = () => {
    const height = dom.getBoundingClientRect().height;
    if (Number.isFinite(height) && height > 0) cache.set(current, height, view.dom.clientWidth || cache.get(current)?.width || 0);
  };
  const ctx: ModeContext = { view, getPos };
  const spec: NodeView = {
    dom,
    ...(base.contentDOM ? { contentDOM: base.contentDOM } : {}),
    update(next, outer, innerDecos) {
      if (isPlaceholder(ctx)) {
        rememberHeight();
        return false;
      }
      if (base.update) {
        if (!base.update(next, outer, innerDecos)) return false;
      } else if (next.type !== current.type || !next.sameMarkup(current)) {
        return false;
      }
      current = next;
      return true;
    },
    destroy() {
      rememberHeight();
      base.destroy?.();
    },
    selectNode() {
      base.selectNode?.();
    },
    deselectNode() {
      base.deselectNode?.();
    },
    stopEvent(event) {
      return base.stopEvent?.(event) ?? false;
    },
  };
  if (base.ignoreMutation) {
    spec.ignoreMutation = (mutation) => base.ignoreMutation?.(mutation) ?? false;
  }
  if (base.stopEvent) {
    spec.stopEvent = (event) => base.stopEvent?.(event) ?? false;
  }
  return spec;
}

function makeWindowNodeView(
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
  decorations: readonly Decoration[],
  innerDecorations: DecorationSource,
  original: NodeViewFactory | undefined,
  cache: BlockHeightCache,
): NodeView | undefined | null {
  const pos = getPos();
  if (typeof pos === "number") {
    try {
      const $pos = view.state.doc.resolve(pos);
      if ($pos.depth !== 0) return original ? original(node, view, getPos, decorations, innerDecorations) : undefined;
    } catch {
      // Fall through and let the normal node view handle it.
    }
  }
  const ctx: ModeContext = { view, getPos };
  if (!isPlaceholder(ctx)) {
    return makeRealNodeView(node, view, getPos, decorations, innerDecorations, original, cache);
  }
  const placeholder = createPlaceholderNodeView(node, cache, () => {
    if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(windowKey, { refresh: true }));
  });
  const updatePlaceholder = placeholder.update;
  const spec: NodeView = {
    ...placeholder,
    update(next, outer, innerDecos) {
      if (!isPlaceholder(ctx)) return false;
      if (updatePlaceholder) return updatePlaceholder(next, outer, innerDecos);
      return next.type === node.type;
    },
  };
  return spec;
}

export function visibleBlockWindow(view: EditorView, scroll: HTMLElement | Window): { from: number; to: number } | null {
  const range = visibleIndexRange(view, scroll);
  if (!range) return null;
  const state = windowKey.getState(view.state);
  const count = view.state.doc.childCount;
  const from = Math.max(0, range.first - WINDOW_MARGIN_BLOCKS);
  const to = Math.min(count, range.last + WINDOW_MARGIN_BLOCKS);
  if (state && state.active && state.from === from && state.to === to) return null;
  return { from, to };
}

export function revealWindowIndex(view: EditorView, index: number): void {
  const state = windowKey.getState(view.state);
  if (!state?.active) return;
  const count = view.state.doc.childCount;
  const target = Math.max(0, Math.min(count - 1, index));
  const from = Math.max(0, target - WINDOW_MARGIN_BLOCKS);
  const to = Math.min(count, target + WINDOW_MARGIN_BLOCKS + 1);
  if (state.from === from && state.to === to) return;
  const scroll = scrollParent(view.dom);
  setPendingAnchor(view, captureAnchor(view, scroll));
  view.dispatch(view.state.tr.setMeta(windowKey, { from, to }));
}

export function wrapNodeViews(
  schema: Schema,
  originals: Record<string, NodeViewFactory>,
  cache: BlockHeightCache,
): Record<string, NodeViewFactory> {
  const result: Record<string, NodeViewFactory> = {};
  for (const name of Object.keys(schema.nodes)) {
    const original = originals[name];
    result[name] = ((node, view, getPos, decorations, innerDecorations) => {
      const state = windowKey.getState(view.state);
      if (!state?.active) {
        // True no-op: below threshold or flag off returns the extension's own view (or undefined
        // to let ProseMirror render natively).
        return original
          ? original(node, view, getPos, decorations, innerDecorations)
          : (undefined as unknown as NodeView);
      }
      return makeWindowNodeView(node, view, getPos, decorations, innerDecorations, original, cache) as NodeView;
    }) as NodeViewFactory;
  }
  return result;
}

function isPlaceholderAt(state: WindowState, index: number): boolean {
  if (!state.active) return false;
  if (index >= state.from && index < state.to) return false;
  return index !== state.pinFrom && index !== state.pinTo;
}

function changedModes(previous: WindowState, next: WindowState, count: number): number[] {
  const changed: number[] = [];
  for (let i = 0; i < count; i += 1) {
    if (isPlaceholderAt(previous, i) !== isPlaceholderAt(next, i)) changed.push(i);
  }
  return changed;
}

function allIndices(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i);
}

export function createWindowPlugin(options: WindowPluginOptions): Plugin<WindowState> {
  const cache = options.cache ?? new BlockHeightCache();

  return new Plugin<WindowState>({
    key: windowKey,
    state: {
      init(_config, state) {
        return initialState(state.doc, state.selection);
      },
      apply(tr, previous, _oldState, newState) {
        const meta = tr.getMeta(windowKey) as WindowMeta | undefined;
        let next = previous;
        const count = newState.doc.childCount;
        const shouldBeActive = count >= WINDOW_THRESHOLD_BLOCKS;
        const pin = selectionRange(newState.doc, newState.selection);
        if (!shouldBeActive) {
          if (previous.active) {
            next = { active: false, from: 0, to: count, pinFrom: pin.from, pinTo: pin.to, revision: previous.revision + 1, width: previous.width, changed: [] };
            next.changed = changedModes(previous, next, count);
            return next;
          }
          next = previous.to === count && previous.pinFrom === pin.from && previous.pinTo === pin.to
            ? previous
            : { ...previous, to: count, pinFrom: pin.from, pinTo: pin.to };
        } else if (!previous.active) {
          next = { active: true, ...clampRange(newState.doc, 0, WINDOW_MARGIN_BLOCKS + WINDOW_INITIAL_BLOCKS), pinFrom: pin.from, pinTo: pin.to, revision: previous.revision + 1, width: previous.width, changed: [] };
        } else {
          const range = tr.docChanged ? clampRange(newState.doc, previous.from, previous.to) : { from: previous.from, to: previous.to };
          const changedRange = range.from !== previous.from || range.to !== previous.to;
          const changedPin = pin.from !== previous.pinFrom || pin.to !== previous.pinTo;
          next = changedRange || changedPin
            ? { ...previous, ...range, pinFrom: pin.from, pinTo: pin.to, revision: previous.revision + (changedPin ? 1 : 0) }
            : previous;
        }
        if (meta) {
          if (meta.from !== undefined || meta.to !== undefined) {
            const range = clampRange(newState.doc, meta.from ?? next.from, meta.to ?? next.to);
            next = { ...next, ...range, revision: next.revision + 1 };
          }
          if (meta.refresh) next = { ...next, revision: next.revision + 1 };
          if (meta.width !== undefined) next = { ...next, width: meta.width, revision: next.revision + 1 };
        }
        if (next === previous) return previous;
        const forceAll = Boolean(meta?.refresh || meta?.width !== undefined || (shouldBeActive && !previous.active));
        next = { ...next, changed: forceAll ? allIndices(count) : changedModes(previous, next, count) };
        return next;
      },
    },
    props: {
      decorations(state) {
        const windowState = windowKey.getState(state);
        if (!windowState || windowState.changed.length === 0 || state.doc.childCount === 0) return DecorationSet.empty;
        const decos: Decoration[] = [];
        let pos = 0;
        let nextChanged = 0;
        for (let i = 0; i < state.doc.childCount && nextChanged < windowState.changed.length; i += 1) {
          const node = state.doc.child(i);
          if (i === windowState.changed[nextChanged]) {
            decos.push(Decoration.node(pos, pos + node.nodeSize, { "data-window-rev": String(windowState.revision) }));
            nextChanged += 1;
          }
          pos += node.nodeSize;
        }
        return decos.length ? DecorationSet.create(state.doc, decos) : DecorationSet.empty;
      },
    },
    view(editorView) {
      let scroll: HTMLElement | Window = scrollParent(editorView.dom);
      let raf = 0;
      let destroyed = false;

      const sync = () => {
        if (destroyed || editorView.isDestroyed || editorView.composing) return;
        const state = windowKey.getState(editorView.state);
        if (!state?.active) return;
        const width = editorView.dom.clientWidth || 0;
        const widthChanged = cache.setWidth(width);
        const range = visibleBlockWindow(editorView, scroll);
        if (!range && !widthChanged) return;
        setPendingAnchor(editorView, captureAnchor(editorView, scroll));
        const tr = editorView.state.tr.setMeta(windowKey, {
          ...(range ?? {}),
          ...(widthChanged ? { width } : {}),
        });
        editorView.dispatch(tr);
      };
      const schedule = () => {
        if (destroyed || raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          sync();
        });
      };
      const onScroll = () => schedule();
      const onResize = () => schedule();
      scroll.addEventListener("scroll", onScroll, { passive: true });
      window.addEventListener("resize", onResize);
      const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => schedule()) : null;
      resizeObserver?.observe(editorView.dom);
      let observedEdges: Element[] = [];
      const edgeObserver = typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(() => schedule(), {
            root: scroll instanceof HTMLElement ? scroll : null,
            rootMargin: "20% 0px 20% 0px",
          })
        : null;
      const observeWindowEdges = () => {
        if (!edgeObserver) return;
        for (const el of observedEdges) edgeObserver.unobserve(el);
        const state = windowKey.getState(editorView.state);
        if (!state?.active) {
          observedEdges = [];
          return;
        }
        const edges: Element[] = [];
        const first = childRectElement(editorView, state.from);
        const last = childRectElement(editorView, Math.min(editorView.state.doc.childCount - 1, state.to - 1));
        if (first) edges.push(first);
        if (last && last !== first) edges.push(last);
        observedEdges = edges;
        for (const el of edges) edgeObserver.observe(el);
      };
      observeWindowEdges();
      schedule();

      return {
        update(view, prevState) {
          if (destroyed || view.isDestroyed) return;
          const nextScroll = scrollParent(view.dom);
          if (nextScroll !== scroll) {
            scroll.removeEventListener("scroll", onScroll);
            scroll = nextScroll;
            scroll.addEventListener("scroll", onScroll, { passive: true });
          }
          const prev = windowKey.getState(prevState);
          const current = windowKey.getState(view.state);
          if (prev && current && prev.active !== current.active) {
            // Crossing the threshold redraws once with the new native/windowed node views.
            queueMicrotask(() => {
              if (destroyed || view.isDestroyed) return;
              const nodeViews = view.props.nodeViews;
              if (nodeViews) view.setProps({ nodeViews: { ...nodeViews } });
            });
          }
          if (prev?.active && !current?.active) {
            cache.setWidth(0);
            schedule();
            return;
          }
          const anchor = takePendingAnchor(view);
          if (anchor && prev && current && (prev.from !== current.from || prev.to !== current.to)) {
            restoreAnchor(view, scroll, anchor);
          }
          observeWindowEdges();
          schedule();
        },
        destroy() {
          destroyed = true;
          if (raf) cancelAnimationFrame(raf);
          scroll.removeEventListener("scroll", onScroll);
          window.removeEventListener("resize", onResize);
          resizeObserver?.disconnect();
          edgeObserver?.disconnect();
        },
      };
    },
  });
}

export function windowPlaceholderHeight(node: PMNode, cache: BlockHeightCache): number {
  return placeholderHeight(node, cache);
}
