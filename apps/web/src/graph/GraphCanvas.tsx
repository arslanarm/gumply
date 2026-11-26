import type { GraphForces, GraphNode } from "@gumply/core";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject, useId } from "react";
import ForceGraph2D, {
  type ForceGraphMethods,
  type LinkObject,
  type NodeObject,
} from "react-force-graph-2d";
import {
  FALLBACK_GRAPH_PALETTE,
  ghostDetail,
  graphPaletteFromStyles,
  isAttachmentNodeId,
  isGhostId,
  isTagNodeId,
  labelledIds,
  neighbourIds,
  nodeColor,
  nodeRadius,
  nodeDetail,
  PAGE_NODE_COLOR,
  type GhostNode,
  type GraphLink,
} from "./graph-model.js";
import {
  DRAG_ALPHA,
  DRAG_THRESHOLD_PX,
  capAlpha,
  fitZoom,
  floorAlpha,
  pickNode,
  visibleBounds,
  type AlphaForce,
  type ArrowDirection,
  type FitItem,
  clockwiseNeighbours,
  nearestInDirection,
} from "./graph-interaction.js";
import { emojiNodeSize, emojiSprite, normaliseIcon } from "./emoji-sprites.js";
import { boundaryForce, clusterLinkFactor, DRIFT_MAX_NODES, driftForce, engineTicks, forceCluster, forcesToken, forceStrengths, LAYOUT_SETTINGS, layoutInputFor, STREAM_MAX_NODES } from "./layout-forces.js";
import { ghostStrokeWidth, linkWidthFor, restingLinkWidth } from "./link-width.js";
import { buildLinkIndex, GHOST_LINK_DASH, linkColorFor, linkDashFor, linkLayerData, linkLayerKey, linkLayerStyle, linksWithin, paintRestingLinks, visibleGraphRect, type LayerLink, type LinkIndex } from "./link-layer.js";
import {
  clusterKeyFor,
  colorSlots,
  computeClusters,
  convexHull,
  corePoints,
  mixColors,
  NO_CLUSTERS,
  rgbOf,
  separateHulls,
  traceRoundedHull,
  type ClusterMode,
  type ClusterNode,
  type Clusters,
} from "./clusters.js";
import { drawnRadius, hasOutline, showsIcon } from "./node-size.js";
import { startLayout } from "./layout-client.js";
import { createDragSimulation, dragGroup, linksOutsideGroup, type DragSimulation } from "./drag-group.js";
import type { GraphPins } from "./graph-pins.js";
import { GraphNodeMenu } from "./GraphNodeMenu.js";
import { browserLayoutStore, cachedLayout, cachesLayout, keepLayout, layoutCacheKey, type CachedClusters, type LayoutStore } from "./layout-cache.js";

let layoutStore: LayoutStore | null | undefined;
/** The browser's graph layout cache, opened on first use (N6). */
function graphLayoutStore(): LayoutStore | null {
  if (layoutStore === undefined) layoutStore = browserLayoutStore();
  return layoutStore;
}
import { t, useT } from "../i18n/index.js";
import { layoutKey } from "../lib/shortcuts.js";

/** N6 B (#9x4duwmg): how long after the last camera change of a big graph its links come back. */
export const GESTURE_IDLE_MS = 150;

/**
 * #5gui4ery: the Weightless drift ticks and paints ~20 fps after the first
 * layout (still ~2.6 px/s because the drift force scales up to match), and
 * after this warm-up, so the layout itself still settles at full rate.
 */
export const DRIFT_TICK_MS = 50;
export const DRIFT_WARMUP_MS = 4000;
const DRIFT_SETTLED_RATE = 60 / (1000 / DRIFT_TICK_MS);
/** #5gui4ery: the least alpha the link and charge forces see while drifting, so clusters hold together. */
export const STRUCTURE_ALPHA_FLOOR = 0.05;

export type CanvasNode = GraphNode | GhostNode;

export interface GraphCanvasProps {
  nodes: readonly CanvasNode[];
  links: readonly GraphLink[];
  /** Page to ring when arriving from a page. */
  highlightId?: string | null;
  /**
   * Local graph: keep this page pinned in the middle and fit the view around
   * it, so its neighbours spread around the centre (#z5abndiz).
   */
  centerId?: string | null;
  testId: string;
  ariaLabel: string;
  showControls?: boolean;
  reducedMotion?: boolean;
  onOpenPage: (id: string) => void;
  onCreatePage?: (title: string) => void;
  /** #5n2p7phw: Escape on the canvas hands the keyboard here (the search field, the List toggle). */
  onLeave?: () => void;
  /**
   * E1: a node's fill instead of the default (first tag, else the page
   * colour), given the theme's palette; null keeps the default. Keep it
   * stable (memoised): a new function re-styles every node.
   */
  colorOf?: (node: GraphNode, palette: readonly string[]) => string | null;
  /**
   * #nadk3urm: the graph panel's Forces (multipliers, 1 = Gumply's own forces).
   * Absent: the defaults. A change re-arranges the graph.
   */
  forces?: GraphForces;
  /**
   * #5gui4ery: "Weightless": no centre pull, a soft boundary and a gentle
   * drift (unless reduced motion is on). Absent: off.
   */
  weightless?: boolean;
  /**
   * #yy347xgi (4): a search shown in context ("Show the rest"): these ids are the matches; every other node, its
   * label and its links are drawn dimmed, as hover dims. Keep it stable (memoised): it's part of the link picture's key.
   */
  spotlight?: ReadonlySet<string> | null;
  /** #yy347xgi (4): fit the view to these ids each time `n` changes (Enter in the search). */
  fitRequest?: { ids: ReadonlySet<string>; n: number } | null;
  /** #9ig2rdw5: the global graph's pins: a dragged page stays where it's dropped; right-click unpins. */
  pins?: GraphPins | null;
  /** #9ig2rdw5: a dropped page stays where it's dropped (default); off, a drag lets it go again (Obsidian-like). */
  pinOnDrop?: boolean;
  /** #9ig2rdw5: bumped to lay the graph out afresh (Reset layout). */
  relayout?: number;
  /**
   * #xb4b54gr: group pages into clusters (links, folder, first tag): a soft
   * area behind each, and a gentle force keeping each together and the
   * groups apart. "off" (the default) draws and moves nothing extra.
   */
  clusterMode?: ClusterMode;
  /**
   * #xb4b54gr: told whether the mode found any groups, so the graph panel can
   * say "No clear groups found" instead of leaving a mode that draws nothing.
   */
  onClustersFound?: (found: { mode: ClusterMode; groups: number }) => void;
}

interface ThemeColors {
  text: string;
  muted: string;
  panel: string;
  /** Canvas background (`--bg`). */
  bg: string;
  accent: string;
  border: string;
  /** Untagged pages (`--graph-page`). */
  page: string;
  palette: readonly string[];
}

type ThemeColorToken = Exclude<keyof ThemeColors, "palette" | "page">;

const FALLBACK_COLORS: ThemeColors = {
  text: "#26251f",
  muted: "#65635c",
  panel: "#ffffff",
  bg: "#f7f6f3",
  accent: "#4f46e5",
  border: "#e6e4dd",
  page: PAGE_NODE_COLOR,
  palette: FALLBACK_GRAPH_PALETTE,
};

/** Empty space kept around the graph when auto-fitting, in CSS px. */
const FIT_PADDING = 40;
/** Room under the lowest node for its label. */
const LABEL_ALLOWANCE = 16;
/** Auto-fit never zooms in further than this (matches the user max zoom). */
const MAX_FIT_ZOOM = 8;
/** #yy347xgi (5): the gap between a tag node's dot and its ring, in CSS px. */
const TAG_RING_GAP_PX = 2.5;
/** #5n2p7phw: the live region waits this long after the last move, so a held key is read out once. */
const ANNOUNCE_DEBOUNCE_MS = 150;
/** #5n2p7phw: a keyboard move brings its node in when it's this close to the canvas's edge (CSS px). */
const KEYBOARD_EDGE_PX = 40;
/** #yy347xgi (4): up to this many matches of a search shown in context get their labels. */
const MATCH_LABELS = 30;
/** ... nor further out (very large vaults still show every node). */
const MIN_FIT_ZOOM = 0.06;
/** Labels fade in between these zoom levels (Q1b: labels scale with zoom). */
const LABEL_FADE_START = 0.8; // #t38fvsrw: node-size.ts's DOT_SHRINK_ZOOM is the same zoom
const LABEL_FADE_END = 1.1;
const LABEL_FONT_PX = 11;
const LABEL_FONT_FAMILY = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif';
/** Gap between a node and its label, and the label line height (CSS px). */
const LABEL_GAP_PX = 4;
/** #9ig2rdw5: the pinned nodes and where, for the layout cache's key ("" when nothing is pinned). */
function pinsVariant(input: { fixed?: Uint8Array; x: Float32Array; y: Float32Array }): string {
  const fixed = input.fixed;
  if (!fixed) return "";
  let out = "|p";
  for (let i = 0; i < fixed.length; i += 1) {
    if (fixed[i]) out += `${i}:${Math.round(input.x[i]!)},${Math.round(input.y[i]!)};`;
  }
  return out;
}
/** #9ig2rdw5: the pin mark's radius, in screen px. */
const PIN_MARK_PX = 3.5;
const LABEL_LINE_PX = 14;
const MAX_LABEL_CHARS = 22;
/** #pifuz5zs: above this many device pixels only the resting link picture is kept (memory). */
const LINK_LAYER_MAX_PIXELS = 8_000_000;
/** #xb4b54gr: how much of its area's colour a page dot in a shaded cluster takes (the rest is the page grey). */
const CLUSTER_DOT_SHARE = 0.6;

function readThemeColors(): ThemeColors {
  if (typeof window === "undefined") return FALLBACK_COLORS;
  const styles = getComputedStyle(document.documentElement);
  const read = (name: ThemeColorToken): string =>
    styles.getPropertyValue(`--${name}`).trim() || FALLBACK_COLORS[name];
  return {
    text: read("text"),
    muted: read("muted"),
    panel: read("panel"),
    bg: read("bg"),
    accent: read("accent"),
    border: read("border"),
    page: styles.getPropertyValue("--graph-page").trim() || PAGE_NODE_COLOR,
    palette: graphPaletteFromStyles(styles),
  };
}

function useThemeColors(): ThemeColors {
  const [colors, setColors] = useState<ThemeColors>(readThemeColors);

  useEffect(() => {
    const update = () => setColors(readThemeColors());
    const query =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    query?.addEventListener?.("change", update);

    const observer =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(update);
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    return () => {
      query?.removeEventListener?.("change", update);
      observer?.disconnect();
    };
  }, []);

  return colors;
}

function useElementSize(ref: RefObject<HTMLDivElement | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    const update = (): void => {
      setSize({ width: element.clientWidth, height: element.clientHeight });
    };
    update();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);

  return size;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** #xb4b54gr: relative luminance (0 black – 1 white) of a `#rgb`, `#rrggbb` or `rgb()` colour; 1 if unreadable. */
function luminance(color: string): number {
  const rgb = rgbOf(color);
  if (!rgb) return 1;
  const [r, g, b] = rgb.map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** `#rrggbb` + alpha → `rgba(...)`, so canvas colours match the CSS theme. */
function withAlpha(color: string, alpha: number): string {
  const value = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(value)) {
    const r = Number.parseInt(value.slice(1, 3), 16);
    const g = Number.parseInt(value.slice(3, 5), 16);
    const b = Number.parseInt(value.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (/^#[0-9a-f]{3}$/i.test(value)) {
    const r = Number.parseInt(value[1]! + value[1]!, 16);
    const g = Number.parseInt(value[2]! + value[2]!, 16);
    const b = Number.parseInt(value[3]! + value[3]!, 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return value;
}

/**
 * Weak spring towards the centre of the canvas. The stock d3 charge force
 * pushes unlinked pages away with nothing pulling them back, which is how an
 * isolated page ended up in a far corner (owner feedback, Q1b). Applied on both
 * axes so every component — linked or not — stays near the fitted view.
 */
interface ForceNode {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
}

interface AxisForce {
  (alpha: number): void;
  initialize: (nodes: ForceNode[]) => void;
}

function axisForce(axis: "x" | "y", strength: number): AxisForce {
  let forceNodes: ForceNode[] = [];

  const force: AxisForce = (alpha) => {
    for (const node of forceNodes) {
      if (axis === "x") {
        node.vx = (node.vx ?? 0) + (0 - (node.x ?? 0)) * strength * alpha;
      } else {
        node.vy = (node.vy ?? 0) + (0 - (node.y ?? 0)) * strength * alpha;
      }
    }
  };
  force.initialize = (next: ForceNode[]): void => {
    forceNodes = next;
  };
  return force;
}

function countOf(node: CanvasNode): number {
  return isGhostId(node.id) ? (node as GhostNode).refCount : (node as GraphNode).linkCount;
}

function titleOf(node: CanvasNode): string {
  return isGhostId(node.id) ? (node as GhostNode).title : (node as GraphNode).title;
}

function endpointId(value: string | number | NodeObject<CanvasNode> | undefined): string {
  if (value !== undefined && value !== null && typeof value === "object") return String(value.id);
  return value === undefined || value === null ? "" : String(value);
}

interface FitTarget {
  centerX: number;
  centerY: number;
  zoom: number;
}

/** Per-node drawing data, computed once per data/theme change, not per frame. */
interface NodeStyle {
  /** Drawn radius in CSS px (half the emoji size for icon nodes). */
  radius: number;
  ghost: boolean;
  /** A whiteboard (spec/whiteboard §2): drawn as a rounded square. */
  board: boolean;
  /** Pre-rendered page icon (#emmyabbj); drawn instead of the dot. */
  emoji: HTMLCanvasElement | null;
  /** Fill colour (pages only). */
  fill: string;
  /** Truncated label text. */
  label: string;
  /** Label width at LABEL_FONT_PX, in CSS px (for label-aware fitting). */
  labelWidth: number;
  /** #t25yqzpj: the tooltip's title (bold), then today's details line. */
  tooltipTitle: string;
  tooltipDetail: string;
  /** #5n2p7phw: what the live region says when the keyboard reaches it ("Basil, 16 links, #garden"). */
  spoken: string;
  /** #9ig2rdw5: the title alone, so "pinned" can follow it in the read-out. */
  spokenTitle: string;
}

let measureContext: CanvasRenderingContext2D | null | undefined;

/** Width of a label in CSS px; a rough estimate where canvas text isn't available. */
function measureLabel(text: string): number {
  if (measureContext === undefined) {
    measureContext =
      typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
    if (measureContext) measureContext.font = `${LABEL_FONT_PX}px ${LABEL_FONT_FAMILY}`;
  }
  return measureContext ? measureContext.measureText(text).width : text.length * LABEL_FONT_PX * 0.56;
}

type PositionedNode = CanvasNode & { x?: number; y?: number; vx?: number; vy?: number; fx?: number; fy?: number };

interface DragState {
  node: PositionedNode;
  pointerId: number;
  startX: number;
  startY: number;
  /** Graph-space offset from the pointer to the node centre, kept while dragging. */
  offsetX: number;
  offsetY: number;
  moved: boolean;
}

const TOOLTIP_OFFSET_X = 14;
const TOOLTIP_OFFSET_Y = 16;

/** Shared canvas for the global graph and the local panel. */
export function GraphCanvas({
  nodes,
  links,
  highlightId = null,
  centerId = null,
  testId,
  ariaLabel,
  showControls = false,
  reducedMotion = false,
  onOpenPage,
  onCreatePage,
  onLeave,
  colorOf,
  forces,
  weightless = false,
  spotlight = null,
  fitRequest = null,
  pins = null,
  pinOnDrop = true,
  relayout = 0,
  clusterMode = "off",
  onClustersFound,
}: GraphCanvasProps) {
  useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const tooltipTitleRef = useRef<HTMLElement>(null);
  const tooltipDetailRef = useRef<HTMLSpanElement>(null);
  const graphRef = useRef<ForceGraphMethods<CanvasNode, GraphLink> | undefined>(undefined);
  const fitTimer = useRef<number | null>(null);
  const size = useElementSize(containerRef);
  /** #nadk3urm: the effects re-run when a force changes, not when a new object has the same values. */
  const forcesKey = `${forcesToken(forces)}${weightless ? "|weightless" : ""}`;
  const pinsRef = useRef(pins);
  pinsRef.current = pins;
  const pinOnDropRef = useRef(pinOnDrop);
  pinOnDropRef.current = pinOnDrop;
  const forcesRef = useRef(forces);
  forcesRef.current = forces;
  const forcesKeyRef = useRef(forcesKey);
  forcesKeyRef.current = forcesKey;
  const linksRef = useRef(links);
  linksRef.current = links;
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const weightlessRef = useRef(weightless);
  weightlessRef.current = weightless;
  /**
   * #55nncqiu: a drag on a worker-laid (big) graph: the group it moves (the
   * page and its neighbours), the links that stay in the cached picture, the
   * group's own simulation and a dirty-flag frame loop (one redraw per actual
   * movement, never an idle frame). Null otherwise.
   */
  const bigDragRef = useRef<{ token: number; outside: Uint8Array; inside: Uint8Array; sim: DragSimulation; frame: number; dirty: boolean; active: boolean } | null>(null);
  const bigDragTokens = useRef(0);
  /** #9ig2rdw5: the page menu (right-click on a page), where it opens. */
  const [nodeMenu, setNodeMenu] = useState<{ id: string; x: number; y: number; fromKeyboard?: boolean } | null>(null);
  /** Closing a menu opened from the keyboard hands the focus back to the canvas (still on its page). */
  const closeNodeMenu = useCallback(() => {
    setNodeMenu((open) => {
      if (open?.fromKeyboard) window.setTimeout(() => containerRef.current?.focus(), 0);
      return null;
    });
  }, []);
  /**
   * How many times a changed set of forces has re-arranged the graph (0 at first): lets tests check that
   * a slider re-arranges once per change, not once per key press.
   */
  const [forcesRuns, setForcesRuns] = useState(0);
  const appliedForces = useRef(forcesKey);
  useEffect(() => {
    if (appliedForces.current === forcesKey) return;
    appliedForces.current = forcesKey;
    setForcesRuns((runs) => runs + 1);
  }, [forcesKey]);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const colors = useThemeColors();
  const [ready, setReady] = useState(false);
  /** A worker layout is running (its end, not the settle timer, makes the view ready). */
  const workerRunning = useRef(false);
  /** #pifuz5zs: bumped whenever node positions change (the worker's updates, a drag): the link picture is redrawn. */
  const positionsRef = useRef(0);
  /** Bumped on every applied fit; lets tests (and debugging) observe refits. */
  const [fitGeneration, setFitGeneration] = useState(0);
  /** Why the last fit happened (data, resize, settle, engine, button); for tests and debugging. */
  const [fitReason, setFitReason] = useState("");
  /** The physics engine has stopped since the data last changed (tests wait for it). */
  const [engineStopped, setEngineStopped] = useState(false);
  /**
   * #g95wkd9y: big graphs are laid out in a worker (force-graph's own engine is
   * off); small ones keep force-graph's engine, unchanged.
   */
  const engine = engineTicks(nodes.length, reducedMotion);
  /** #5gui4ery: a small Weightless graph keeps drifting, so its engine never stops on purpose. */
  const continuousDrift = weightless && !reducedMotion && nodes.length > 0 && nodes.length <= DRIFT_MAX_NODES && !engine.worker;
  const continuousDriftRef = useRef(continuousDrift);
  continuousDriftRef.current = continuousDrift;
  /** When the current drift began (its warm-up runs at full rate) and the throttle's timer. */
  const driftSinceRef = useRef(0);
  const driftTimerRef = useRef<number | null>(null);
  const driftThrottleRef = useRef(false);
  /** Bumped when the worker sends positions: requests a redraw. */
  const [layoutFrame, setLayoutFrame] = useState(0);
  /** A big graph being laid out without streaming: its progress (0–1), else null. */
  const [arranging, setArranging] = useState<number | null>(null);

  // N6 B (#9x4duwmg): above STREAM_MAX_NODES a full repaint with every link costs
  // ~3.4 s per zoom step at 4× (headless; 5.9 s at DPR 2), all of it the links'
  // raster. So the links are hidden while the camera moves and drawn again
  // GESTURE_IDLE_MS after the last change; dots, labels and node drags are as before.
  // A ref, not state: the frame force-graph draws right after a zoom event must
  // see it (a state update landed only after that ~1 s frame).
  const gestureRef = useRef(false);
  // Bumped when a gesture ends: a new `linkVisible` makes force-graph draw the links again.
  const [linkEpoch, setLinkEpoch] = useState(0);
  const bigGraphRef = useRef(false);
  bigGraphRef.current = nodes.length > STREAM_MAX_NODES;
  const gestureTimerRef = useRef(0);
  // force-graph's onZoom: every camera change, by the user (wheel, pan, pinch,
  // the + / − / Fit buttons) or by code (the settle's fit tween).
  // The links come back GESTURE_IDLE_MS after the camera last changed *and* the last
  // frame ended (#9x4duwmg B-fix): at DPR 2 a gesture frame takes ~1 s at 4×, so a
  // timer counted from the input alone fired between two wheel steps, and the next
  // frame drew every link mid-gesture.
  const armGestureEnd = useCallback((): void => {
    window.clearTimeout(gestureTimerRef.current);
    gestureTimerRef.current = window.setTimeout(() => {
      gestureTimerRef.current = 0;
      gestureRef.current = false;
      setLinkEpoch((epoch) => epoch + 1);
    }, GESTURE_IDLE_MS);
  }, []);
  const markGesture = useCallback((): void => {
    if (!bigGraphRef.current) return;
    gestureRef.current = true;
    armGestureEnd();
  }, [armGestureEnd]);
  useEffect(() => () => window.clearTimeout(gestureTimerRef.current), []);
  const [pointerHoverId, setHoveredId] = useState<string | null>(null);
  // #5n2p7phw: the node the keyboard is on. It's drawn (and its links cached) exactly as hover: the pointer's node
  // wins while it's over one, and the keyboard's shows again when it leaves.
  const [keyboardId, setKeyboardId] = useState<string | null>(null);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const hoveredId = pointerHoverId ?? (keyboardFocus ? keyboardId : null);
  const keyboardRingId = keyboardFocus ? keyboardId : null;
  const [spoken, setSpoken] = useState("");
  // #5n2p7phw: a held key moves the focus many times; only the node it stops on is read out (@opus-editor).
  const spokenTimer = useRef<number | null>(null);
  const announce = (text: string): void => {
    if (spokenTimer.current !== null) window.clearTimeout(spokenTimer.current);
    spokenTimer.current = window.setTimeout(() => {
      spokenTimer.current = null;
      setSpoken(text);
    }, ANNOUNCE_DEBOUNCE_MS);
  };
  useEffect(() => () => {
    if (spokenTimer.current !== null) window.clearTimeout(spokenTimer.current);
  }, []);
  /** `[` / `]`: the node whose neighbours are being stepped through, where in its ring, and the node landed on. */
  const neighbourCursor = useRef<{ of: string; at: number; landed: string } | null>(null);
  const hintId = useId();
  /**
   * #pifuz5zs: a worker-laid graph whose layout has finished draws its resting
   * links from a cached picture (see `onFramePre`); force-graph then draws only
   * the hovered node's own links, on top. While the worker still moves nodes,
   * force-graph draws every link, as before.
   */
  const workerGraphRef = useRef(false);
  workerGraphRef.current = engine.worker;
  const linkLayerOn = (): boolean => workerGraphRef.current && !workerRunning.current;
  const linkVisible = useCallback(
    (link: LinkObject<CanvasNode, GraphLink>) => {
      if (gestureRef.current) return false;
      // #55nncqiu: a big graph's drag: the group's links are painted live in one
      // batch (onFramePre), the rest is the frozen cached picture.
      if (bigDragRef.current) return false;
      if (!linkLayerOn()) return true;
      const hovered = hoveredRef.current;
      if (hovered === null) return false;
      // Above the memory cap there's no faded picture: while hovering, every link is drawn live, as before.
      if (linkLayersRef.current.idleOnly) return true;
      return endpointId(link.source) === hovered || endpointId(link.target) === hovered;
    },
    [linkEpoch, hoveredId], // eslint-disable-line react-hooks/exhaustive-deps
  );
  /** Set once the user zooms, pans or drags: auto-fit then stops moving the camera. */
  const userViewRef = useRef(false);
  /** Highest alpha the forces see (see `capAlpha`); lowered while dragging. */
  const alphaCapRef = useRef(Number.POSITIVE_INFINITY);
  /** #5gui4ery: false while the canvas is off screen; the Weightless drift pauses then. */
  const onScreenRef = useRef(true);
  /** The fitted view Weightless's boundary holds the clusters inside (graph units). */
  const boundaryCenterRef = useRef({ x: 0, y: 0 });
  const boundaryRadiusRef = useRef(0);

  /** Identity of the drawn data set; fit again when it (not just render) changes. */
  const dataKey = useMemo(
    () => `${nodes.map((node) => node.id).join("\u0000")}|${links.length}`,
    [nodes, links],
  );

  // #5gui4ery: a drift nobody can see still costs CPU, so it pauses while the
  // canvas is off screen (the tab-hidden case is checked when the force ticks).
  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const visible = entries.some((entry) => entry.isIntersecting);
      onScreenRef.current = visible;
      if (!continuousDriftRef.current) return;
      if (visible) graphRef.current?.resumeAnimation();
      else graphRef.current?.pauseAnimation();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The warm-up clock; turning Weightless off stops the throttle and its paused animation.
  useEffect(() => {
    if (continuousDrift) {
      driftSinceRef.current = performance.now();
      return;
    }
    if (driftTimerRef.current !== null) window.clearTimeout(driftTimerRef.current);
    driftTimerRef.current = null;
    driftThrottleRef.current = false;
    graphRef.current?.resumeAnimation();
  }, [continuousDrift]);
  useEffect(
    () => () => {
      if (driftTimerRef.current !== null) window.clearTimeout(driftTimerRef.current);
    },
    [],
  );

  /** #5gui4ery: after settling, tick and paint the drift at ~20 fps (the force scales up to match). */
  const onEngineTick = useCallback(() => {
    if (!continuousDriftRef.current || driftTimerRef.current !== null || driftThrottleRef.current) return;
    if (!onScreenRef.current || document.hidden) return;
    if (alphaCapRef.current !== Number.POSITIVE_INFINITY) return; // a drag is settling: full rate
    if (performance.now() - driftSinceRef.current < DRIFT_WARMUP_MS) return;
    const graph = graphRef.current;
    if (!graph) return;
    // Pause once this frame has scheduled its next rAF; resume for the next drift step.
    window.setTimeout(() => {
      if (!continuousDriftRef.current || !onScreenRef.current || alphaCapRef.current !== Number.POSITIVE_INFINITY) return;
      if (driftTimerRef.current !== null) return;
      graph.pauseAnimation();
      driftThrottleRef.current = true;
      driftTimerRef.current = window.setTimeout(() => {
        driftTimerRef.current = null;
        driftThrottleRef.current = false;
        if (continuousDriftRef.current && onScreenRef.current) graph.resumeAnimation();
      }, DRIFT_TICK_MS);
    }, 0);
  }, []);

  const neighbours = useMemo(
    () => (hoveredId ? neighbourIds(links, hoveredId) : new Set<string>()),
    [hoveredId, links],
  );

  const labelIds = useMemo(
    () =>
      labelledIds(
        nodes.map((node) => ({ id: node.id, count: countOf(node) })),
        hoveredId,
        neighbours,
      ),
    [nodes, hoveredId, neighbours],
  );

  const maxCount = useMemo(
    () => nodes.reduce((max, node) => Math.max(max, countOf(node)), 0),
    [nodes],
  );

  const ghostById = useMemo(
    () => new Map(nodes.filter((node) => isGhostId(node.id)).map((node) => [node.id, node as GhostNode])),
    [nodes],
  );

  /**
   * #xb4b54gr: the drawn nodes' clusters. Recomputed only when what they're
   * computed from changes (node ids, links, and the folder or tag in those
   * modes), not on every page-list poll; colours keep their slot across runs.
   */
  const clusterNodes = useMemo<ClusterNode[]>(
    () =>
      nodes.map((node) => {
        const page = !isGhostId(node.id) && !isTagNodeId(node.id) && !isAttachmentNodeId(node.id);
        const meta = node as GraphNode;
        return { id: node.id, clusterable: page, parentId: page ? (meta.parentId ?? null) : null, tags: page ? (meta.tags ?? []) : [] };
      }),
    [nodes],
  );
  /** Re-cluster (and re-lay out) only when the mode or the drawn content changes (see clusterKeyFor). */
  const clusterKey = useMemo(() => clusterKeyFor(clusterMode, dataKey, clusterNodes), [clusterMode, dataKey, clusterNodes]);
  const previousSlots = useRef<Map<string, number>>(new Map());
  /** Big graphs in links mode: Louvain runs in the layout worker, which posts the clusters back. */
  const clustersInWorker = engine.worker && clusterMode === "links";
  const [workerClusters, setWorkerClusters] = useState<{ key: string; clusters: Clusters } | null>(null);
  const clusterKeyRef = useRef(clusterKey);
  clusterKeyRef.current = clusterKey;
  const { clusters, clusterSlots } = useMemo(() => {
    if (clusterMode === "off") {
      previousSlots.current = new Map();
      return { clusters: NO_CLUSTERS, clusterSlots: [] as number[] };
    }
    const next = clustersInWorker
      ? workerClusters !== null && workerClusters.key === clusterKey
        ? workerClusters.clusters
        : NO_CLUSTERS
      : computeClusters(clusterMode, clusterNodes, links);
    const { slots, byId } = colorSlots(next, clusterNodes.map((node) => node.id), previousSlots.current);
    previousSlots.current = byId;
    return { clusters: next, clusterSlots: slots };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clusterKey, clustersInWorker, workerClusters]);
  const clustersRef = useRef(clusters);
  clustersRef.current = clusters;
  // Report what was found once the mode's answer is in (in the worker's case, when it arrives).
  const clustersAnswered = !clustersInWorker || (workerClusters !== null && workerClusters.key === clusterKey);
  useEffect(() => {
    if (clusterMode === "off" || !clustersAnswered || nodes.length === 0) return;
    onClustersFound?.({ mode: clusterMode, groups: clusters.list.length });
  }, [clusters, clusterMode, clustersAnswered, nodes.length, onClustersFound]);
  const clusterSlotsRef = useRef(clusterSlots);
  clusterSlotsRef.current = clusterSlots;
  /** Cluster by node id (force-graph's engine hands the force node objects). */
  const clusterById = useMemo(() => {
    const byId = new Map<string, number>();
    nodes.forEach((node, i) => {
      const c = clusters.of[i] ?? -1;
      if (c >= 0) byId.set(node.id, c);
    });
    return byId;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clusters]);

  const nodeStyles = useMemo(() => {
    const styles = new Map<string, NodeStyle>();
    // A user group's or the first tag's colour wins; else a page in a shaded cluster takes a tint of its
    // area's colour (#xb4b54gr, @lead), so the dots say which group they're in, not only the area.
    const fillOf = (node: GraphNode): string => {
      const own = colorOf?.(node, colors.palette) ?? nodeColor(node, colors.palette, colors.page);
      const c = clusterById.get(node.id);
      if (own !== colors.page || c === undefined) return own;
      const area = colors.palette[(clusterSlots[c] ?? c) % colors.palette.length];
      return area ? mixColors(area, colors.page, CLUSTER_DOT_SHARE) : own;
    };
    for (const node of nodes) {
      const ghost = isGhostId(node.id);
      const title = titleOf(node);
      const truncated = title.length > MAX_LABEL_CHARS;
      const label = truncated ? `${title.slice(0, MAX_LABEL_CHARS - 1)}…` : title;
      const detail = ghost ? ghostDetail(node as GhostNode) : nodeDetail(node as GraphNode);
      const dotRadius = nodeRadius(countOf(node), maxCount);
      const icon = ghost ? null : normaliseIcon((node as GraphNode).icon);
      const emoji = icon ? emojiSprite(icon) : null;
      styles.set(node.id, {
        // An emoji node is a bit bigger than its dot so the icon reads, and
        // still grows with links; picking, rings, labels and fit use it.
        radius: emoji ? emojiNodeSize(dotRadius) / 2 : dotRadius,
        ghost,
        board: !ghost && (node as GraphNode).kind === "whiteboard",
        emoji,
        fill: ghost ? "" : fillOf(node as GraphNode),
        label,
        labelWidth: measureLabel(label),
        // #t25yqzpj: the tooltip names the page (in bold), then the details.
        tooltipTitle: title,
        tooltipDetail: detail,
        spoken: `${title}, ${detail.split(" · ").join(", ")}`,
        spokenTitle: title,
      });
    }
    return styles;
  }, [nodes, maxCount, colors.palette, colors.page, colorOf, clusterById, clusterSlots]);

  /** Labels drawn when nothing is hovered: what the fit has to keep in view. */
  const restingLabelIds = useMemo(
    () =>
      labelledIds(
        nodes.map((node) => ({ id: node.id, count: countOf(node) })),
        null,
        new Set<string>(),
      ),
    [nodes],
  );

  /** Link colours parsed once per theme, not once per link per frame. */
  const linkPaint = useMemo(
    () => ({
      idle: withAlpha(colors.muted, 0.32),
      faded: withAlpha(colors.muted, 0.08),
      active: withAlpha(colors.accent, 0.85),
      halo: withAlpha(colors.accent, 0.14),
      labelHalo: withAlpha(colors.panel, 0.82),
    }),
    [colors],
  );

  /**
   * Fit every node into view (Q1b #1), in screen space: node circles and labels
   * are drawn at a constant CSS size, so their radius — not just the centre —
   * has to be kept inside the canvas. Computed here instead of `zoomToFit` so
   * the zoom is capped: a 1–2 node vault doesn't get blown up 20×.
   */
  const fitTarget = useCallback((only?: ReadonlySet<string>): FitTarget | null => {
    const { width, height } = sizeRef.current;
    if (width < 40 || height < 40 || nodes.length === 0) return null;

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    const bare: FitItem[] = [];
    const withLabels: FitItem[] = [];
    let focus: PositionedNode | null = null;

    for (const node of nodes as PositionedNode[]) {
      const { x, y } = node;
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (only && !only.has(node.id)) continue;
      const px = x as number;
      const py = y as number;
      minX = Math.min(minX, px);
      maxX = Math.max(maxX, px);
      minY = Math.min(minY, py);
      maxY = Math.max(maxY, py);
      if (centerId !== null && node.id === centerId) focus = node;

      const style = nodeStyles.get(node.id);
      const r = style?.radius ?? 4;
      // Without labels: the node plus the old fixed label allowance below it.
      bare.push({ x: px, y: py, left: r, right: r, top: r, bottom: r + LABEL_ALLOWANCE });
      // With labels: the full label width and height (labels can be wide).
      const pinned = node.id === highlightId || node.id === centerId;
      const labelled = style && (restingLabelIds.has(node.id) || pinned);
      const half = labelled ? Math.max(r, style.labelWidth / 2 + 2) : r;
      withLabels.push({
        x: px,
        y: py,
        left: half,
        right: half,
        top: r,
        bottom: labelled ? r + LABEL_GAP_PX + LABEL_LINE_PX : r,
      });
    }
    if (minX > maxX) return null;

    // Local graph: the current page is the centre of the view; otherwise the
    // middle of the drawing.
    const centerX = focus ? (focus.x as number) : (minX + maxX) / 2;
    const centerY = focus ? (focus.y as number) : (minY + maxY) / 2;
    const halfWidth = width / 2 - FIT_PADDING;
    const halfHeight = height / 2 - FIT_PADDING;

    // Labels only show from LABEL_FADE_START on. If the graph only fits below
    // that zoom, they are hidden anyway and only the nodes have to fit.
    const labelZoom = fitZoom(withLabels, centerX, centerY, halfWidth, halfHeight);
    const zoom =
      labelZoom >= LABEL_FADE_START
        ? labelZoom
        : Math.min(fitZoom(bare, centerX, centerY, halfWidth, halfHeight), LABEL_FADE_START);

    return {
      centerX,
      centerY,
      zoom: clamp(Number.isFinite(zoom) ? zoom : MAX_FIT_ZOOM, MIN_FIT_ZOOM, MAX_FIT_ZOOM),
    };
  }, [nodes, nodeStyles, restingLabelIds, centerId, highlightId]);

  // The running camera animation (fit), if any. force-graph's own animated
  // `centerAt`/`zoom` can't be cancelled and keep writing the camera every
  // frame, so a pan started while a fit was running snapped back when the
  // layout settled. Ours stops as soon as the user takes the camera.
  const cameraFrame = useRef<number | null>(null);

  const stopCameraAnimation = useCallback((): void => {
    if (cameraFrame.current !== null) window.cancelAnimationFrame(cameraFrame.current);
    cameraFrame.current = null;
  }, []);

  const moveCamera = useCallback(
    (target: { centerX: number; centerY: number; zoom: number }, duration: number): void => {
      const graph = graphRef.current;
      if (!graph) return;
      stopCameraAnimation();
      const apply = (x: number, y: number, k: number) => {
        graph.zoom(k);
        graph.centerAt(x, y);
      };
      if (duration <= 0) {
        apply(target.centerX, target.centerY, target.zoom);
        return;
      }
      const from = { ...graph.centerAt(), k: graph.zoom() };
      const start = performance.now();
      const step = (now: number) => {
        const t = Math.min(1, (now - start) / duration);
        const eased = t * (2 - t); // quadratic ease-out, like force-graph's
        apply(
          from.x + (target.centerX - from.x) * eased,
          from.y + (target.centerY - from.y) * eased,
          from.k + (target.zoom - from.k) * eased,
        );
        cameraFrame.current = t < 1 ? window.requestAnimationFrame(step) : null;
      };
      cameraFrame.current = window.requestAnimationFrame(step);
    },
    [stopCameraAnimation],
  );

  useEffect(() => stopCameraAnimation, [stopCameraAnimation]);

  const fitView = useCallback(
    (duration: number, reason: string, only?: ReadonlySet<string>): void => {
      const graph = graphRef.current;
      const target = fitTarget(only);
      if (!graph || !target) return;
      moveCamera(target, duration);
      // #5gui4ery: remember the fitted view in graph units: Weightless holds its
      // boundary there (a margin inside the canvas), fixed until the next Fit.
      const { width, height } = sizeRef.current;
      if (width > 0 && height > 0) {
        boundaryCenterRef.current = { x: target.centerX, y: target.centerY };
        boundaryRadiusRef.current = (0.8 * Math.min(width, height)) / 2 / Math.max(0.06, target.zoom);
      }
      // The camera is "auto" again until the user moves it.
      userViewRef.current = false;
      setFitGeneration((generation) => generation + 1);
      setFitReason(reason);
    },
    [fitTarget, moveCamera],
  );

  // #yy347xgi (4): Enter in the search fits the view to its matches ("Show the rest"; nothing happened, before).
  // The user asked for this view, so it's kept: a data change's fit (the graph just re-drawn) fits to the matches
  // again instead of to everything, and the settle's auto-fit leaves it alone. A new spotlight forgets it.
  const matchFitRef = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    matchFitRef.current = null;
  }, [spotlight]);
  const fitRequestN = fitRequest?.n ?? 0;
  useEffect(() => {
    if (!fitRequest || fitRequest.ids.size === 0) return;
    matchFitRef.current = fitRequest.ids;
    fitView(reducedMotion ? 0 : 400, "matches", fitRequest.ids);
    userViewRef.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitRequestN]);

  /** Fit only if the user hasn't zoomed, panned or dragged since the last fit. */
  const autoFit = useCallback(
    (duration: number, reason: string): void => {
      if (!userViewRef.current) fitView(duration, reason);
    },
    [fitView],
  );

  // #5gui4ery: once Weightless has warmed up and drifted for a moment, fit the
  // view to it once; the boundary then tracks that view as it changes.
  const weightlessFitted = useRef(false);
  useEffect(() => {
    if (!weightless) {
      weightlessFitted.current = false;
      return;
    }
    if (weightlessFitted.current) return;
    const timer = window.setTimeout(() => {
      weightlessFitted.current = true;
      fitView(reducedMotion ? 0 : 300, "weightless");
    }, DRIFT_WARMUP_MS + 250);
    return () => window.clearTimeout(timer);
  }, [weightless, fitView, reducedMotion]);

  const settleTimer = useRef<number | null>(null);

  const clearSettleTimer = useCallback((): void => {
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    settleTimer.current = null;
  }, []);

  /**
   * Auto-fit is requested on data change and on resize (Q1b #1). The short
   * delay lets react-force-graph apply the new graph data and gives freshly
   * added nodes their first coordinates.
   */
  const scheduleFit = useCallback(
    (duration: number, markReady: boolean, reason: string): void => {
      if (typeof window === "undefined") return;
      if (fitTimer.current !== null) window.clearTimeout(fitTimer.current);
      fitTimer.current = window.setTimeout(() => {
        fitTimer.current = null;
        // #yy347xgi (4): a fit to the matches the user asked for is kept over a data change.
        const pinned = matchFitRef.current;
        // Matches renamed or deleted meanwhile (none of them drawn any more): forget the pin and fit as usual. A canvas
        // too small to fit into (a collapsed panel) keeps the pin for later (@opus-editor).
        if (pinned && nodesRef.current.some((node) => pinned.has(node.id))) {
          fitView(duration, "matches", pinned);
          userViewRef.current = true;
        } else {
          matchFitRef.current = null;
          fitView(duration, reason);
        }
        if (markReady) setReady(true);
      }, 80);
    },
    [fitView],
  );

  const lastDataKey = useRef<string | null>(null);
  const lastSizeKey = useRef("");
  useEffect(() => {
    if (size.width <= 0 || size.height <= 0) return;
    const newData = lastDataKey.current !== dataKey;
    lastDataKey.current = dataKey;
    const sizeKey = `${size.width}x${size.height}`;
    const resized = lastSizeKey.current !== sizeKey;
    lastSizeKey.current = sizeKey;
    if (newData) {
      setReady(false);
      setEngineStopped(false);
      alphaCapRef.current = Number.POSITIVE_INFINITY;
    }

    // Draw the whole graph immediately (even while physics is still moving)…
    scheduleFit(0, false, newData ? "data" : resized ? "resize" : "inputs");
    // …and mark the view ready once the layout has settled. Resize has no
    // engine stop, so it settles after the tween; new data normally settles on
    // `onEngineStop`, with a fallback if the engine reports nothing.
    clearSettleTimer();
    settleTimer.current = window.setTimeout(() => {
      settleTimer.current = null;
      autoFit(0, "settle");
      // A worker layout still running hasn't settled: it marks ready itself when done
      // (else `data-graph-ready` said true ~8 s into a 30 s layout on the 10k vault).
      if (!workerRunning.current) setReady(true);
    }, newData ? 4000 : 600);

    return () => {
      if (fitTimer.current !== null) window.clearTimeout(fitTimer.current);
      fitTimer.current = null;
      clearSettleTimer();
    };
  }, [dataKey, size.width, size.height, scheduleFit, autoFit, clearSettleTimer]);

  // Physics: springy but calm, and every component (even a page with no links)
  // is pulled towards the middle so auto-fit never has to chase a far corner.
  // Deliberately *not* re-run on resize: reheating would move a settled graph
  // right after the resize fit and leave nodes outside the new viewport.
  const hasSize = size.width > 0;
  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || !hasSize) return;

    // Every strength comes from forceStrengths, the worker's too (#nadk3urm: with
    // the panel's Forces). Small vaults get a firmer centring pull so an isolated
    // page doesn't drift away from a 3-node cluster; big vaults stay airy. The
    // local graph's pull is shaped like the (tall, narrow) panel (#z5abndiz),
    // with enough nodes to fill an area (a 2–3 node star would just collapse
    // into a line along the panel's long side).
    const { width, height } = sizeRef.current;
    // #5gui4ery: Weightless's boundary follows the visible area at the current
    // zoom, so the dots stay roughly in view instead of spreading to a huge
    // size-based radius.
    const viewRadius = Math.min(width, height) / 2 / Math.max(0.06, graph.zoom?.() ?? 1);
    const strengths = forceStrengths(nodes.length, { local: centerId !== null, width, height, forces, weightless, reducedMotion, boundaryRadius: viewRadius });

    // #5gui4ery: while Weightless drifts, the link and charge forces never fall
    // silent: a floor keeps the clusters held together (a drag still caps alpha).
    const structural = (force: AlphaForce): AlphaForce => {
      const capped = capAlpha(force, alphaCapRef);
      return weightless
        ? floorAlpha(capped, () => (alphaCapRef.current === Number.POSITIVE_INFINITY ? STRUCTURE_ALPHA_FLOOR : 0))
        : capped;
    };

    const link = graph.d3Force("link") as AlphaForce | undefined;
    (link?.distance as ((value: number) => unknown) | undefined)?.(strengths.linkDistance);
    // #xb4b54gr: links between clusters are relaxed, so groups sit apart (big graphs: in the worker); the
    // per-link factor composes with the "Link force" multiplier (#nadk3urm, in strengths.linkStrength).
    const clustered = clusterById.size > 0 && !engine.worker;
    const endId = (end: unknown) => (typeof end === "object" && end !== null ? (end as { id: string }).id : String(end));
    (link?.strength as ((value: number | ((link: { source: unknown; target: unknown }) => number)) => unknown) | undefined)?.(
      clustered
        ? (edge) => strengths.linkStrength * clusterLinkFactor(clusterById.get(endId(edge.source)) ?? -1, clusterById.get(endId(edge.target)) ?? -1)
        : strengths.linkStrength,
    );
    if (link) graph.d3Force("link", structural(link) as never);

    const charge = graph.d3Force("charge") as AlphaForce | undefined;
    (charge?.strength as ((value: number) => unknown) | undefined)?.(strengths.chargeStrength);
    (charge?.distanceMax as ((value: number) => unknown) | undefined)?.(strengths.chargeDistanceMax);
    if (charge) graph.d3Force("charge", structural(charge) as never);

    // Local graph: pin the current page in the middle.
    if (centerId !== null) {
      const focus = nodes.find((node) => node.id === centerId) as PositionedNode | undefined;
      if (focus) {
        focus.fx = 0;
        focus.fy = 0;
      }
    }
    // #5gui4ery: Weightless has no centre force at all; a soft boundary holds
    // the picture roughly in view, and a small graph also gets the gentle drift.
    if (strengths.centerStrengthX !== 0) {
      graph.d3Force("x", capAlpha(axisForce("x", strengths.centerStrengthX) as never, alphaCapRef) as never);
    } else {
      graph.d3Force("x", null);
    }
    if (strengths.centerStrengthY !== 0) {
      graph.d3Force("y", capAlpha(axisForce("y", strengths.centerStrengthY) as never, alphaCapRef) as never);
    } else {
      graph.d3Force("y", null);
    }
    graph.d3Force(
      "boundary",
      strengths.boundaryRadius > 0
        ? (boundaryForce(
            () => boundaryRadiusRef.current,
            strengths.boundaryStrength,
            () => boundaryCenterRef.current,
          ) as never)
        : null,
    );
    graph.d3Force(
      "drift",
      strengths.driftStrength > 0
        ? (driftForce(
            strengths.driftStrength,
            () => !document.hidden && onScreenRef.current,
            // At ~20 fps the per-tick push is scaled up, so the float keeps its ~2.6 px/s pace.
            () => (performance.now() - driftSinceRef.current < DRIFT_WARMUP_MS ? 1 : DRIFT_SETTLED_RATE),
          ) as never)
        : null,
    );
    // #xb4b54gr: clusters held together and apart (big graphs: in the worker).
    graph.d3Force(
      "cluster",
      clusterById.size > 0 && !engine.worker
        ? (capAlpha(
            forceCluster<PositionedNode>((node) => clusterById.get(node.id) ?? -1) as never,
            alphaCapRef,
          ) as never)
        : null,
    );
    // The worker lays out big graphs: reheating force-graph's engine would run
    // its ticks on the main thread (#g95wkd9y).
    if (!engine.worker) {
      setEngineStopped(false);
      graph.d3ReheatSimulation();
    }
  }, [dataKey, hasSize, nodes, centerId, engine.worker, forcesKey, clusterById]); // eslint-disable-line react-hooks/exhaustive-deps

  // #9ig2rdw5: the pins hold their pages in place (fixed in the simulation and in the worker's layout); an unpinned
  // page is let go and the graph settles around it again. Only the global graph pins.
  useEffect(() => {
    if (!pins || centerId !== null) return;
    let released = false;
    for (const node of nodes as PositionedNode[]) {
      const at = pins.positions.get(node.id);
      if (at) {
        node.fx = node.x = at[0];
        node.fy = node.y = at[1];
      } else if (node.fx !== undefined && node.fx !== null) {
        node.fx = undefined;
        node.fy = undefined;
        released = true;
      }
    }
    positionsRef.current += 1;
    if (released && !engine.worker) graphRef.current?.d3ReheatSimulation();
  }, [nodes, pins, centerId, engine.worker]);

  // #9ig2rdw5: Reset layout: the pins are gone (above); the graph arranges itself afresh, at full strength.
  const lastRelayout = useRef(relayout);
  useEffect(() => {
    if (lastRelayout.current === relayout) return;
    lastRelayout.current = relayout;
    if (engine.worker) return; // the worker's layout effect re-runs on `relayout`
    alphaCapRef.current = Number.POSITIVE_INFINITY;
    userViewRef.current = false;
    graphRef.current?.d3ReheatSimulation();
  }, [relayout, engine.worker]);

  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const nodeStylesRef = useRef(nodeStyles);
  nodeStylesRef.current = nodeStyles;
  const ghostByIdRef = useRef(ghostById);
  ghostByIdRef.current = ghostById;
  const hoveredRef = useRef(hoveredId);
  hoveredRef.current = hoveredId;
  const spotlightRef = useRef(spotlight);
  spotlightRef.current = spotlight;
  /** #yy347xgi (4): a new number for every new spotlight (the link picture's key carries it). */
  const spotlightVersionCounter = useRef(0);
  const spotlightVersion = useMemo(() => {
    void spotlight;
    spotlightVersionCounter.current += 1;
    return spotlightVersionCounter.current;
  }, [spotlight]);
  const spotlightVersionRef = useRef(spotlightVersion);
  spotlightVersionRef.current = spotlightVersion;
  const centerIdRef = useRef(centerId);
  centerIdRef.current = centerId;

  // Dev/e2e-only probe: node positions in container CSS px.
  useEffect(() => {
    if (!import.meta.env.DEV || typeof window === "undefined") return;
    const registry = ((window as unknown as { __gumplyGraphs?: Record<string, unknown> })
      .__gumplyGraphs ??= {});
    registry[testId] = {
      nodes: () => {
        const graph = graphRef.current;
        if (!graph) return [];
        return nodesRef.current.map((node) => {
          const positioned = node as PositionedNode;
          const point = graph.graph2ScreenCoords(positioned.x ?? 0, positioned.y ?? 0);
          return {
            id: node.id,
            x: point.x,
            y: point.y,
            // #t38fvsrw: the radius as drawn at this zoom.
            r: drawnRadius(nodeStylesRef.current.get(node.id)?.radius ?? 0, graph.zoom()),
            board: nodeStylesRef.current.get(node.id)?.board ?? false,
          };
        });
      },
      zoom: () => graphRef.current?.zoom() ?? 1,
      hovered: () => hoveredRef.current,
      /** #yy347xgi (4): the matches of a search shown in context, or null. */
      spotlight: () => (spotlightRef.current ? [...spotlightRef.current] : null),
      // #xb4b54gr: the groups drawn (sizes, biggest first) and the clusters key.
      clusters: () => ({ sizes: clustersRef.current.list.map((info) => info.size), modularity: clustersRef.current.modularity ?? null }),
      // #xb4b54gr: each area's outline as last drawn (before padding), in container CSS px.
      areas: () => {
        const graph = graphRef.current;
        if (!graph) return [];
        return (hullCache.current?.hulls ?? []).map((hull) => hull.map(([x, y]) => graph.graph2ScreenCoords(x, y)));
      },
    };
    return () => {
      delete registry[testId];
    };
  }, [testId]);

  /**
   * Draws every node and label in one pass after the links, batched by colour
   * (one fill per tag colour instead of one per node) and skipping nodes outside
   * the viewport. Replaces force-graph's per-node `nodeCanvasObject` calls.
   */
  const drawNodes = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number): void => {
      const k = Math.max(scale, 0.05);
      const styles = nodeStylesRef.current;
      // #t38fvsrw: far out (a spread graph at fit), dots shrink with the zoom so they don't pile up.
      const sized = (radius: number) => drawnRadius(radius, k);
      const transform = ctx.getTransform();
      const dpr = transform.a / k || 1;
      const bounds = visibleBounds(transform, ctx.canvas.width, ctx.canvas.height, 80 * dpr);

      const fade = clamp((scale - LABEL_FADE_START) / (LABEL_FADE_END - LABEL_FADE_START), 0, 1);
      const dimmedPass: Array<[PositionedNode, NodeStyle]> = [];
      const brightPass: Array<[PositionedNode, NodeStyle]> = [];
      for (const node of nodesRef.current as PositionedNode[]) {
        const x = node.x;
        const y = node.y;
        if (x === undefined || y === undefined) continue;
        if (x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY) continue;
        const style = styles.get(node.id);
        if (!style) continue;
        const hoverDim = hoveredId !== null && node.id !== hoveredId && !neighbours.has(node.id);
        // #yy347xgi (4): outside a search shown in context; the hovered node and its neighbours still light up.
        const spotDim = spotlight !== null && !spotlight.has(node.id) && node.id !== hoveredId && !neighbours.has(node.id);
        (hoverDim || spotDim ? dimmedPass : brightPass).push([node, style]);
      }

      ctx.save();

      // Soft halo for the page the user came from, like Obsidian's active note.
      const highlighted = highlightId
        ? (nodesRef.current.find((node) => node.id === highlightId) as PositionedNode | undefined)
        : undefined;
      const highlightStyle = highlightId ? styles.get(highlightId) : undefined;
      if (highlighted?.x !== undefined && highlighted.y !== undefined && highlightStyle) {
        const dimmed =
          hoveredId !== null && highlightId !== hoveredId && !neighbours.has(highlightId as string);
        ctx.globalAlpha = dimmed ? 0.18 : 1;
        ctx.beginPath();
        ctx.arc(highlighted.x, highlighted.y, (sized(highlightStyle.radius) + 6) / k, 0, Math.PI * 2);
        ctx.fillStyle = linkPaint.halo;
        ctx.fill();
      }

      const paintCircles = (items: Array<[PositionedNode, NodeStyle]>, alpha: number): void => {
        if (items.length === 0) return;
        ctx.globalAlpha = alpha;
        const fills = new Map<string, Path2D>();
        // #yy347xgi (5): tag nodes get a ring of their own colour around the dot, at every size, so they read apart
        // from pages (keep it if dots ever shrink, #t38fvsrw).
        const rings = new Map<string, Path2D>();
        const outlines = new Path2D();
        const ghosts = new Path2D();
        let ghostCount = 0;
        const emojis: Array<[number, number, number, HTMLCanvasElement, boolean]> = [];
        for (const [node, style] of items) {
          const x = node.x as number;
          const y = node.y as number;
          const drawn = sized(style.radius);
          const r = drawn / k;
          // Far out, an icon too small to read is drawn as a plain dot in the page's colour.
          if (style.emoji && showsIcon(drawn)) {
            emojis.push([x, y, r, style.emoji, style.board]);
            continue;
          }
          if (style.ghost) {
            ghosts.moveTo(x + r, y);
            ghosts.arc(x, y, r, 0, Math.PI * 2);
            ghostCount += 1;
            continue;
          }
          let path = fills.get(style.fill);
          if (!path) {
            path = new Path2D();
            fills.set(style.fill, path);
          }
          if (style.board) {
            // A rounded square around the dot's circle: boards read apart at a glance.
            path.roundRect(x - r, y - r, r * 2, r * 2, r * 0.3);
            if (hasOutline(drawn)) outlines.roundRect(x - r, y - r, r * 2, r * 2, r * 0.3);
            continue;
          }
          path.moveTo(x + r, y);
          path.arc(x, y, r, 0, Math.PI * 2);
          // A tiny dot has no outline (a ring in the panel's colour would cover most of it).
          if (hasOutline(drawn)) {
            outlines.moveTo(x + r, y);
            outlines.arc(x, y, r, 0, Math.PI * 2);
          }
          if (isTagNodeId(node.id)) {
            let ring = rings.get(style.fill);
            if (!ring) {
              ring = new Path2D();
              rings.set(style.fill, ring);
            }
            const ringR = r + TAG_RING_GAP_PX / k;
            ring.moveTo(x + ringR, y);
            ring.arc(x, y, ringR, 0, Math.PI * 2);
          }
        }
        for (const [fill, path] of fills) {
          ctx.fillStyle = fill;
          ctx.fill(path);
        }
        if (fills.size > 0) {
          // #t38fvsrw: the outline keeps its width when dots shrink, for the look: thinned under a pixel it reads
          // as a smudge. Dots under 3 px skip it altogether (hasOutline), which is also the cheapest to draw.
          ctx.lineWidth = 1.2 / k;
          ctx.strokeStyle = colors.panel;
          ctx.stroke(outlines);
        }
        if (rings.size > 0) {
          ctx.lineWidth = 1.5 / k;
          for (const [fill, ring] of rings) {
            ctx.strokeStyle = fill;
            ctx.stroke(ring);
          }
        }
        if (ghostCount > 0) {
          ctx.setLineDash([4 / k, 3 / k]);
          // N6 3b: under one device pixel (Skia's hairline path), like the links.
          ctx.lineWidth = ghostStrokeWidth(window.devicePixelRatio) / k;
          ctx.strokeStyle = colors.muted;
          ctx.stroke(ghosts);
          ctx.setLineDash([]);
        }
        // Page icons: one drawImage of a cached sprite each, no text shaping.
        if (emojis.length > 0) {
          // A disc in the canvas colour first, so link ends don't show
          // through thin or transparent glyphs (🕸, ✈️ …).
          const backs = new Path2D();
          const boardFrames = new Path2D();
          let boardIcons = 0;
          for (const [x, y, r, , board] of emojis) {
            if (board) {
              // An icon board keeps its square shape: a framed tile behind it.
              backs.roundRect(x - r, y - r, r * 2, r * 2, r * 0.4);
              boardFrames.roundRect(x - r, y - r, r * 2, r * 2, r * 0.4);
              boardIcons += 1;
              continue;
            }
            backs.moveTo(x + r * 0.85, y);
            backs.arc(x, y, r * 0.85, 0, Math.PI * 2);
          }
          ctx.fillStyle = colors.bg;
          ctx.fill(backs);
          if (boardIcons > 0) {
            ctx.lineWidth = 1.2 / k;
            ctx.strokeStyle = colors.muted;
            ctx.stroke(boardFrames);
          }
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "high";
          for (const [x, y, r, sprite, board] of emojis) {
            // Inset a little inside a board's tile so the frame shows.
            const size = board ? r * 1.6 : r * 2;
            ctx.drawImage(sprite, x - size / 2, y - size / 2, size, size);
          }
        }
      };
      paintCircles(dimmedPass, 0.18);
      paintCircles(brightPass, 1);

      // Accent ring: current page and hovered node.
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1.6 / k;
      ctx.strokeStyle = colors.accent;
      for (const [node, style] of brightPass) {
        if (node.id !== highlightId && node.id !== hoveredId) continue;
        ctx.beginPath();
        ctx.arc(node.x as number, node.y as number, (sized(style.radius) + 3) / k, 0, Math.PI * 2);
        ctx.stroke();
      }
      // #5n2p7phw: the keyboard's node gets a dashed ring outside the hover ring, so focus reads apart from hover.
      if (keyboardRingId) {
        const focused = (nodesRef.current as PositionedNode[]).find((node) => node.id === keyboardRingId);
        const style = styles.get(keyboardRingId);
        if (focused?.x !== undefined && focused.y !== undefined && style) {
          ctx.setLineDash([3 / k, 2 / k]);
          ctx.beginPath();
          ctx.arc(focused.x, focused.y, (sized(style.radius) + 6) / k, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // #9ig2rdw5: a pinned page carries a small pin mark at its top right, dimmed with its page.
      const pinnedIds = pinsRef.current?.positions;
      if (pinnedIds && pinnedIds.size > 0) {
        for (const [pass, alpha] of [[dimmedPass, 0.18], [brightPass, 1]] as const) {
          const marks = new Path2D();
          let count = 0;
          for (const [node, style] of pass) {
            if (!pinnedIds.has(node.id)) continue;
            // Out on the diagonal, past the tag ring (+3 px), so the mark reads as its own shape.
            const offset = (sized(style.radius) * 0.71 + 4) / k;
            const cx = (node.x as number) + offset;
            const cy = (node.y as number) - offset;
            marks.moveTo(cx + PIN_MARK_PX / k, cy);
            marks.arc(cx, cy, PIN_MARK_PX / k, 0, Math.PI * 2);
            count += 1;
          }
          if (count === 0) continue;
          ctx.globalAlpha = alpha;
          ctx.fillStyle = colors.accent;
          ctx.lineWidth = 1.5 / k;
          ctx.strokeStyle = colors.panel;
          ctx.stroke(marks);
          ctx.fill(marks);
        }
        ctx.globalAlpha = 1;
      }

      // Labels last, so they sit above every node (Obsidian does the same).
      const labelled = labelIds;
      ctx.font = `${LABEL_FONT_PX / k}px ${LABEL_FONT_FAMILY}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.lineJoin = "round";
      ctx.lineWidth = 3 / k;
      ctx.strokeStyle = linkPaint.labelHalo;
      const paintLabels = (items: Array<[PositionedNode, NodeStyle]>, dimmed: boolean): void => {
        for (const [node, style] of items) {
          const id = node.id;
          // #yy347xgi (4): a few matches are labelled, so "where is it" has an answer at a glance.
          const matchLabel = spotlight !== null && spotlight.size <= MATCH_LABELS && spotlight.has(id);
          if (!labelled.has(id) && highlightId !== id && !matchLabel) continue;
          const pinned = id === hoveredId || id === highlightId || matchLabel;
          const alpha = dimmed ? 0.18 : pinned ? 1 : fade;
          if (alpha <= 0.02) continue;
          ctx.globalAlpha = alpha;
          const x = node.x as number;
          const y = (node.y as number) + (sized(style.radius) + LABEL_GAP_PX) / k;
          ctx.strokeText(style.label, x, y);
          ctx.fillStyle = style.ghost ? colors.muted : colors.text;
          ctx.fillText(style.label, x, y);
        }
      };
      paintLabels(dimmedPass, true);
      paintLabels(brightPass, false);

      ctx.restore();
    },
    [colors, highlightId, hoveredId, neighbours, labelIds, linkPaint, spotlight, keyboardRingId, pins?.version],
  );
  // After each painted frame: if the camera is still moving, the idle wait starts over
  // from here (#9x4duwmg B-fix), so a slow frame can't outlast it.
  const onFramePost = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number): void => {
      drawNodes(ctx, scale);
      if (gestureRef.current) armGestureEnd();
    },
    [drawNodes, armGestureEnd],
  );

  /**
   * #xb4b54gr: a soft rounded area behind each cluster, before the links: a
   * palette colour at low opacity with a faint edge, no name (@plony). Hulls
   * are recomputed only when positions change (each engine tick, or each
   * worker update).
   */
  const hullCache = useRef<{ key: string; hulls: Array<Array<[number, number]>> } | null>(null);
  /** Bumped on every node-drag step (and the drop), so a dragged page's area follows it on the worker path. */
  const dragStepRef = useRef(0);
  const dark = useMemo(() => luminance(colors.bg) < 0.4, [colors.bg]);
  const drawClusters = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number): void => {
      const { of, list } = clustersRef.current;
      if (list.length === 0) return;
      const drawn = nodesRef.current as PositionedNode[];
      const k = Math.max(scale, 0.05);
      // A worker-laid graph only moves on its updates; the engine moves every tick.
      const key = engine.worker ? `${layoutFrame}|${drawn.length}|${clusterKey}|${dragStepRef.current}` : "";
      let hulls = hullCache.current && key !== "" && hullCache.current.key === key ? hullCache.current.hulls : null;
      if (!hulls) {
        const points: Array<Array<[number, number]>> = list.map(() => []);
        drawn.forEach((node, i) => {
          const c = of[i] ?? -1;
          if (c < 0 || node.x === undefined || node.y === undefined) return;
          points[c]!.push([node.x, node.y]);
        });
        hulls = points.map((set) => convexHull(corePoints(set)));
        hullCache.current = { key, hulls };
      }
      // Room around the outermost pages: mostly constant on screen, so a zoomed-in area stays snug.
      const pad = 4 + 16 / k;
      const fill = dark ? 0.12 : 0.075;
      const edge = dark ? 0.28 : 0.2;
      const dimmed = hoveredId !== null;
      // Areas never overlap: hulls that would touch are cut apart (cheap: C ≤ 40).
      const shapes = separateHulls(hulls, pad);
      ctx.save();
      shapes.forEach((hull, c) => {
        if (hull.length === 0) return;
        const slot = clusterSlotsRef.current[c] ?? c;
        const color = colors.palette[slot % colors.palette.length] ?? colors.accent;
        ctx.beginPath();
        traceRoundedHull(ctx, hull, pad);
        // Opacity through globalAlpha: theme colours may be rgb() as well as hex.
        // Tighter groups read stronger: the per-cluster strength (0.2–1) maps to 0.52–1 of the tint, so a
        // loose group of a connected web stays visible (the force uses the raw strength). Half while a node is hovered.
        const strength = (dimmed ? 0.5 : 1) * (0.4 + 0.6 * (clustersRef.current.list[c]?.strength ?? 1));
        ctx.globalAlpha = fill * strength;
        ctx.fillStyle = color;
        ctx.fill();
        ctx.globalAlpha = edge * strength;
        // Under one device pixel, like every other whole-graph stroke (the Skia hairline path).
        ctx.lineWidth = ghostStrokeWidth(window.devicePixelRatio) / k;
        ctx.strokeStyle = color;
        ctx.stroke();
      });
      ctx.restore();
    },
    [colors, dark, engine.worker, layoutFrame, hoveredId, clusterKey],
  );

  /**
   * force-graph only repaints when it thinks something changed. Our node layer
   * is drawn in `onRenderFramePost`, so hand it a new (no-op) node accessor
   * whenever that layer's inputs change: that prop change requests a redraw.
   */
  const hideBuiltInNodes = useMemo(() => {
    void drawNodes;
    void drawClusters;
    void nodeStyles;
    void layoutFrame;
    return () => false;
  }, [drawNodes, drawClusters, nodeStyles, layoutFrame]);

  const handleNodeClick = useCallback(
    (node: CanvasNode) => {
      const ghost = ghostByIdRef.current.get(node.id);
      if (ghost) {
        if (onCreatePage) onCreatePage(ghost.title);
        return;
      }
      onOpenPage(node.id);
    },
    [onCreatePage, onOpenPage],
  );
  const handleNodeClickRef = useRef(handleNodeClick);
  handleNodeClickRef.current = handleNodeClick;

  /** The links as typed index pairs (#znabmb8n), once per data version. */
  const currentLinkIndex = (): LinkIndex => {
    const version = graphDataVersionRef.current;
    if (linkIndexRef.current.version !== version) {
      const data = graphDataRef.current;
      linkIndexRef.current = {
        version,
        index: buildLinkIndex(data.nodes as never, data.links as unknown as LayerLink[], (link) =>
          linkDashFor(endpointId(link.target as Parameters<typeof endpointId>[0])) !== null,
        ),
      };
    }
    return linkIndexRef.current.index!;
  };
  /** One frame: tick only while the pointer moved (or, after release, until settled); one redraw per tick. */
  const bigDragStep = (big: NonNullable<typeof bigDragRef.current>): void => {
    big.frame = 0;
    if (bigDragRef.current !== big) return;
    if (big.active && !big.dirty) return;
    big.dirty = false;
    const settled = big.sim.tick();
    positionsRef.current += 1;
    graphRef.current?.d3ReheatSimulation();
    if (settled) {
      finishBigDrag(big);
      return;
    }
    if (!big.active || big.dirty) big.frame = window.requestAnimationFrame(() => bigDragStep(big));
  };
  const markBigDrag = (big: NonNullable<typeof bigDragRef.current>): void => {
    big.dirty = true;
    if (big.frame === 0) big.frame = window.requestAnimationFrame(() => bigDragStep(big));
  };
  /**
   * #55nncqiu: a drag starts on a big graph: the dragged page and the pages up
   * to two links away move through a simulation of their own, one redraw per
   * tick; the rest holds still in the frozen cached picture.
   */
  const startBigDrag = (node: CanvasNode): void => {
    const index = currentLinkIndex();
    const start = index.nodes.indexOf(node as never);
    if (start < 0) return;
    const group = dragGroup(index, start);
    const { width, height } = sizeRef.current;
    const strengths = forceStrengths(index.nodes.length, { local: false, width, height, forces: forcesRef.current });
    const sim = createDragSimulation(index, group, { ...strengths, chargeDistanceMax: LAYOUT_SETTINGS.chargeDistanceMax });
    const outside = linksOutsideGroup(index, group);
    bigDragRef.current = {
      token: (bigDragTokens.current += 1),
      outside,
      inside: outside.map((bit) => 1 - bit),
      sim,
      frame: 0,
      dirty: false,
      active: true,
    };
    // Rebuild the frozen picture once, without the group's links.
    positionsRef.current += 1;
    // A test/debug probe: set while a big drag is running, cleared when it settles.
    containerRef.current?.setAttribute("data-graph-bigdrag", "1");
  };
  /** The group has settled: the whole picture is drawn again once, and the arrangement kept for next time. */
  const finishBigDrag = (big: NonNullable<typeof bigDragRef.current>): void => {
    if (bigDragRef.current !== big) return;
    if (big.frame) window.cancelAnimationFrame(big.frame);
    bigDragRef.current = null;
    containerRef.current?.removeAttribute("data-graph-bigdrag");
    positionsRef.current += 1;
    graphRef.current?.d3ReheatSimulation();
    keepArrangedLayout();
  };
  /** After a drag, a big graph's cached layout is what the user arranged (under the pins' key). */
  const keepArrangedLayout = (): void => {
    const drawn = nodesRef.current as PositionedNode[];
    const store = cachesLayout(drawn.length) ? graphLayoutStore() : null;
    if (!store || centerIdRef.current !== null) return;
    const { width, height } = sizeRef.current;
    const input = layoutInputFor(drawn, linksRef.current, {
      centerId: null,
      width,
      height,
      reducedMotion: false,
      forces: forcesRef.current,
      weightless: weightlessRef.current,
    });
    const key = layoutCacheKey(drawn.map((node) => node.id), input.links, `|0${forcesKeyRef.current ? `|f${forcesKeyRef.current}` : ""}${pinsVariant(input)}`);
    void keepLayout(store, key, { x: Float32Array.from(drawn, (node) => node.x ?? 0), y: Float32Array.from(drawn, (node) => node.y ?? 0) });
  };
  useEffect(
    () => () => {
      const big = bigDragRef.current;
      if (big?.frame) window.cancelAnimationFrame(big.frame);
      bigDragRef.current = null;
      containerRef.current?.removeAttribute("data-graph-bigdrag");
    },
    [],
  );

  /**
   * Pointer handling (#74jpajdy): hover, click and drag pick nodes against
   * their live positions with a ≥28 px target (see graph-interaction.ts).
   * A press on a node is kept away from d3-zoom, so it drags the node instead
   * of panning; a press on empty canvas still pans.
   */
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let drag: DragState | null = null;
    let lastPointer: { x: number; y: number } | null = null;
    let hoverFrame = 0;

    const local = (event: PointerEvent | MouseEvent): { x: number; y: number } => {
      const rect = container.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };

    const pick = (point: { x: number; y: number }): PositionedNode | null => {
      const graph = graphRef.current;
      if (!graph) return null;
      const g = graph.screen2GraphCoords(point.x, point.y);
      const styles = nodeStylesRef.current;
      const zoom = graph.zoom();
      // #t38fvsrw: hit-test the dot as drawn (pickNode keeps a minimum hit area for small dots).
      return pickNode(nodesRef.current as PositionedNode[], g.x, g.y, zoom, (node) =>
        drawnRadius(styles.get(node.id)?.radius ?? 0, zoom),
      );
    };

    const showTooltip = (node: PositionedNode | null, point: { x: number; y: number } | null): void => {
      const tip = tooltipRef.current;
      if (!tip) return;
      const style = node ? nodeStylesRef.current.get(node.id) : undefined;
      if (!style || !point) {
        tip.hidden = true;
        return;
      }
      const title = tooltipTitleRef.current;
      const detail = tooltipDetailRef.current;
      if (title && title.textContent !== style.tooltipTitle) title.textContent = style.tooltipTitle;
      if (detail && detail.textContent !== style.tooltipDetail) detail.textContent = style.tooltipDetail;
      tip.hidden = false;
      // Above the pointer: the node's label sits below the node, so a tooltip
      // underneath would cover it.
      const maxX = container.clientWidth - tip.offsetWidth - 8;
      const maxY = container.clientHeight - tip.offsetHeight - 8;
      const x = clamp(point.x + TOOLTIP_OFFSET_X, 8, Math.max(8, maxX));
      const above = point.y - tip.offsetHeight - TOOLTIP_OFFSET_Y;
      const y = above >= 8 ? above : Math.min(maxY, point.y + TOOLTIP_OFFSET_Y + LABEL_LINE_PX);
      tip.style.transform = `translate(${x}px, ${y}px)`;
    };

    const setHover = (node: PositionedNode | null): void => {
      const id = node ? node.id : null;
      if (hoveredRef.current !== id) {
        hoveredRef.current = id;
        setHoveredId(id);
      }
      container.style.cursor = drag?.moved ? "grabbing" : node ? "pointer" : "";
    };

    const updateHover = (): void => {
      hoverFrame = 0;
      if (drag || !lastPointer) return;
      // N6 B: no hover picking while a big graph's camera moves (a hover change
      // re-renders and repaints); the next pointer move after it picks again.
      if (gestureRef.current) return;
      const node = pick(lastPointer);
      setHover(node);
      showTooltip(node, lastPointer);
    };

    const onPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0 || !event.isPrimary) return;
      // Pan or node drag: the user has the camera now; stop any running fit.
      stopCameraAnimation();
      const point = local(event);
      const node = pick(point);
      const graph = graphRef.current;
      if (!node || !graph) return;
      const g = graph.screen2GraphCoords(point.x, point.y);
      drag = {
        node,
        pointerId: event.pointerId,
        startX: point.x,
        startY: point.y,
        offsetX: (node.x ?? g.x) - g.x,
        offsetY: (node.y ?? g.y) - g.y,
        moved: false,
      };
      container.setPointerCapture?.(event.pointerId);
    };

    // d3-zoom (pan) and force-graph listen for mousedown on the canvas: a press
    // that starts on a node must not reach them.
    const onMouseDown = (event: MouseEvent): void => {
      if (!drag) return;
      event.stopPropagation();
      event.preventDefault();
    };

    const onPointerMove = (event: PointerEvent): void => {
      const point = local(event);
      lastPointer = point;
      if (drag && event.pointerId === drag.pointerId) {
        const graph = graphRef.current;
        if (!graph) return;
        if (!drag.moved) {
          if (Math.hypot(point.x - drag.startX, point.y - drag.startY) < DRAG_THRESHOLD_PX) return;
          drag.moved = true;
          userViewRef.current = true;
          alphaCapRef.current = DRAG_ALPHA;
          showTooltip(null, null);
          setHover(drag.node);
          if (workerGraphRef.current && !workerRunning.current) startBigDrag(drag.node);
        }
        const g = graph.screen2GraphCoords(point.x, point.y);
        drag.node.fx = drag.node.x = g.x + drag.offsetX;
        drag.node.fy = drag.node.y = g.y + drag.offsetY;
        // #xb4b54gr: a dragged page's area follows it, on big graphs too (the areas' cache key counts drag steps).
        dragStepRef.current += 1;
        const big = bigDragRef.current;
        if (big) {
          // #55nncqiu: one frame per actual movement; the frozen picture stays put.
          markBigDrag(big);
        } else {
          positionsRef.current += 1;
          // Keep the simulation awake (alpha is capped, so this stays calm).
          graph.d3ReheatSimulation();
        }
        return;
      }
      if (event.buttons !== 0) {
        // Panning the background: the user owns the camera now.
        userViewRef.current = true;
        showTooltip(null, null);
        return;
      }
      if (!hoverFrame) hoverFrame = window.requestAnimationFrame(updateHover);
    };

    const endDrag = (event: PointerEvent, cancelled: boolean): void => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const { node, moved } = drag;
      drag = null;
      if (container.hasPointerCapture?.(event.pointerId)) {
        container.releasePointerCapture(event.pointerId);
      }
      if (moved) {
        dragStepRef.current += 1;
        // #9ig2rdw5: on the global graph a dropped page stays there (pinned). Elsewhere it's released
        // (Obsidian-like); the local graph's centre page stays pinned where it was dropped.
        const pinsNow = pinsRef.current;
        // A page already pinned moves its pin, even with "keep where dropped" off.
        if (pinsNow && node.fx != null && node.fy != null && (pinOnDropRef.current || pinsNow.positions.has(node.id))) {
          pinsNow.pin(node.id, node.fx, node.fy);
        } else if (node.id !== centerIdRef.current) {
          node.fx = undefined;
          node.fy = undefined;
        }
        positionsRef.current += 1;
        // Let neighbours settle; alpha stays capped until the engine stops. Weightless
        // never stops on its own, so there the cap is lifted when the drag ends.
        if (continuousDriftRef.current) alphaCapRef.current = Number.POSITIVE_INFINITY;
        const big = bigDragRef.current;
        if (big) {
          // #55nncqiu: release the group's simulation so it settles and the loop
          // ends (tick only reports settled after release).
          big.sim.release();
          big.active = false;
          big.dirty = true;
          if (big.frame === 0) big.frame = window.requestAnimationFrame(() => bigDragStep(big));
        } else {
          graphRef.current?.d3ReheatSimulation();
        }
      } else if (!cancelled) {
        handleNodeClickRef.current(node);
      }
      const point = local(event);
      lastPointer = point;
      const hovered = pick(point);
      setHover(hovered);
      showTooltip(hovered, point);
    };

    const onPointerUp = (event: PointerEvent): void => endDrag(event, false);
    // #9ig2rdw5: right-click on a page opens its menu (open, pin, unpin); elsewhere the browser's menu stays.
    const onContextMenu = (event: MouseEvent): void => {
      if (!pinsRef.current) return;
      const node = pick(local(event as PointerEvent));
      if (!node) return;
      event.preventDefault();
      showTooltip(null, null);
      setNodeMenu({ id: node.id, x: event.clientX, y: event.clientY });
    };
    const onPointerCancel = (event: PointerEvent): void => endDrag(event, true);

    const onPointerLeave = (): void => {
      if (drag) return;
      lastPointer = null;
      setHover(null);
      showTooltip(null, null);
    };

    const onWheel = (): void => {
      stopCameraAnimation();
      userViewRef.current = true;
    };

    container.addEventListener("pointerdown", onPointerDown, true);
    container.addEventListener("mousedown", onMouseDown, true);
    container.addEventListener("pointermove", onPointerMove);
    container.addEventListener("pointerup", onPointerUp);
    container.addEventListener("pointercancel", onPointerCancel);
    container.addEventListener("pointerleave", onPointerLeave);
    container.addEventListener("wheel", onWheel, { capture: true, passive: true });
    container.addEventListener("contextmenu", onContextMenu);
    return () => {
      if (hoverFrame) window.cancelAnimationFrame(hoverFrame);
      container.removeEventListener("pointerdown", onPointerDown, true);
      container.removeEventListener("mousedown", onMouseDown, true);
      container.removeEventListener("pointermove", onPointerMove);
      container.removeEventListener("pointerup", onPointerUp);
      container.removeEventListener("pointercancel", onPointerCancel);
      container.removeEventListener("pointerleave", onPointerLeave);
      container.removeEventListener("wheel", onWheel, true);
      container.removeEventListener("contextmenu", onContextMenu);
    };
  }, []);

  const settleLayout = useCallback(() => {
    clearSettleTimer();
    alphaCapRef.current = Number.POSITIVE_INFINITY;
    // Never yank the camera after the user zoomed, panned or dragged a node.
    autoFit(reducedMotion ? 0 : 300, "engine");
    setReady(true);
    setEngineStopped(true);
  }, [clearSettleTimer, autoFit, reducedMotion]);

  // With the worker laying the graph out, force-graph's engine (0 ticks)
  // "stops" at once: that isn't the layout settling.
  const handleEngineStop = useCallback(() => {
    if (!engine.worker) settleLayout();
  }, [engine.worker, settleLayout]);

  // #g95wkd9y: big graphs: the worker lays them out from where the nodes are
  // now (force-graph's start positions, or the last layout before a filter
  // change, so nothing jumps) and streams positions into the shared nodes.
  // Reduced motion: one update, when it has settled.
  const settleLayoutRef = useRef(settleLayout);
  settleLayoutRef.current = settleLayout;
  useEffect(() => {
    if (!engine.worker || !hasSize) return;
    workerRunning.current = true;
    // Every run, not only new data: a re-arrange (the centre page or reduced motion
    // changed) hasn't settled either; the worker's `done` marks ready again.
    setReady(false);
    setEngineStopped(false);
    const drawn = nodes as PositionedNode[];
    const { width, height } = sizeRef.current;
    const cluster = !clustersInWorker && clustersRef.current.list.length > 0 ? clustersRef.current.of : undefined;
    const input = layoutInputFor(drawn, links, {
      centerId,
      width,
      height,
      reducedMotion,
      forces,
      weightless,
      ...(cluster ? { cluster } : {}),
    });
    if (clustersInWorker) {
      input.clusterLinks = {
        ids: drawn.map((node) => node.id),
        clusterable: Uint8Array.from(drawn, (node) => (isGhostId(node.id) || isTagNodeId(node.id) || isAttachmentNodeId(node.id) ? 0 : 1)),
      };
    }
    const runKey = clusterKeyRef.current;
    // Above STREAM_MAX_NODES (or with reduced motion) the graph is drawn once,
    // settled; meanwhile its start layout shows dimmed with a status. With a
    // layout cache, only once the cache has no layout for it (no "Arranging"
    // flash before a kept layout).
    const arrange = () => setArranging(input.stream ? null : 0);
    const place = (x: Float32Array, y: Float32Array) => {
      for (let i = 0; i < drawn.length; i += 1) {
        const node = drawn[i]!;
        // #9ig2rdw5: a pinned page stays where the user put it.
        node.x = node.fx ?? x[i];
        node.y = node.fy ?? y[i];
        node.vx = 0;
        node.vy = 0;
      }
      positionsRef.current += 1;
      setLayoutFrame((frame) => frame + 1);
    };
    const settled = () => {
      workerRunning.current = false;
      setArranging(null);
      settleLayoutRef.current();
    };
    // N6 (#9x4duwmg): a big graph laid out before, unchanged, shows its kept
    // positions at once. The key is taken before the worker gets (and
    // detaches) the input's arrays.
    const store = cachesLayout(drawn.length) ? graphLayoutStore() : null;
    const keyStart = performance.now();
    // #9ig2rdw5: the pins are part of the key: a layout made around other pins isn't this one.
    // #xb4b54gr: so is the grouping (mode, and the folders or tags it uses).
    const key = store
      ? layoutCacheKey(drawn.map((node) => node.id), input.links, `${centerId ?? ""}|${reducedMotion ? 1 : 0}|${runKey}${forcesKey ? `|f${forcesKey}` : ""}${pinsVariant(input)}`)
      : "";
    // Its main-thread cost, readable by the perf probes (`graph-layout-key`).
    if (store) performance.measure?.("graph-layout-key", { start: keyStart });
    let cancelled = false;
    let cancel: () => void = () => {};
    if (!store) arrange();
    // #xb4b54gr: the worker's clusters for this run, kept with its positions.
    let found: CachedClusters | undefined;
    const deliverClusters = (clusters: CachedClusters) =>
      setWorkerClusters({ key: runKey, clusters: { of: clusters.of, list: clusters.list, ...(clusters.modularity === undefined ? {} : { modularity: clusters.modularity }) } });
    void cachedLayout(store, key, drawn.length).then((kept) => {
      if (cancelled) return;
      // A kept layout without the clusters this mode needs from the worker is a miss.
      if (kept && (!clustersInWorker || kept.clusters)) {
        // The clusters first, then the positions: the same order as the worker's.
        if (clustersInWorker && kept.clusters) deliverClusters(kept.clusters);
        place(kept.x, kept.y);
        settled();
        return;
      }
      if (store) arrange();
      cancel = startLayout(input, (update) => {
        if (update.type === "clusters") {
          found = { of: update.of, list: update.list, ...(update.modularity === undefined ? {} : { modularity: update.modularity }) };
          deliverClusters(found);
          return;
        }
        if (update.type === "progress") {
          setArranging(update.progress);
          return;
        }
        place(update.x, update.y);
        if (update.done) {
          void keepLayout(store, key, { x: update.x, y: update.y, ...(found ? { clusters: found } : {}) });
          settled();
        }
      });
    });
    return () => {
      cancelled = true;
      workerRunning.current = false;
      cancel();
      setArranging(null);
    };
  }, [dataKey, engine.worker, hasSize, centerId, reducedMotion, forcesKey, relayout, clusterKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // force-graph/d3 rewrite `link.source/target` from ids into node objects.
  // Hand it copies: the model's links must keep their string ids, or the next
  // filter pass (`visibleIds.has(link.source)`) drops every link (#pyx74enx).
  // Nodes are shared on purpose so positions survive filtering.
  const graphData = useMemo(
    () => ({
      nodes: [...nodes],
      links: links.map((link) => ({ source: link.source, target: link.target })),
    }),
    [nodes, links],
  );
  const graphDataRef = useRef(graphData);
  graphDataRef.current = graphData;
  /** A new number for every new data set (cheap to put in the link picture's key). */
  const dataVersionCounter = useRef(0);
  const graphDataVersion = useMemo(() => {
    void graphData;
    dataVersionCounter.current += 1;
    return dataVersionCounter.current;
  }, [graphData]);
  const graphDataVersionRef = useRef(graphDataVersion);
  graphDataVersionRef.current = graphDataVersion;
  /** #znabmb8n: the links as typed index pairs, rebuilt when the data version changes. */
  const linkIndexRef = useRef<{ version: number; index: LinkIndex | null }>({ version: -1, index: null });
  /** #yy347xgi (4): which indexed links lie between two matches, per (data, spotlight) version. */
  const spotlightMaskRef = useRef<{ key: string; masks: { within: Uint8Array; outside: Uint8Array } | null }>({ key: "", masks: null });
  const spotlightMask = (index: LinkIndex, spot: ReadonlySet<string>): { within: Uint8Array; outside: Uint8Array } => {
    const key = `${linkIndexRef.current.version}|${spotlightVersionRef.current}`;
    if (spotlightMaskRef.current.key !== key || !spotlightMaskRef.current.masks) {
      const within = linksWithin(index, spot);
      spotlightMaskRef.current = { key, masks: { within, outside: within.map((bit) => 1 - bit) } };
    }
    return spotlightMaskRef.current.masks!;
  };

  /**
   * #pifuz5zs: the resting links as a picture. Built from the frame that would
   * have drawn them anyway (so warming it costs nothing extra), then only copied
   * while the camera, the positions, the data and the colours stay the same.
   * The faded picture (shown while a node is hovered) is built in the next idle
   * moment, so even the first hover just copies it.
   */
  const linkLayersRef = useRef<{ key: string; idle: HTMLCanvasElement | null; faded: HTMLCanvasElement | null; spare: HTMLCanvasElement[]; idleJob: number; idleOnly: boolean }>({
    key: "",
    idle: null,
    faded: null,
    spare: [],
    idleJob: 0,
    idleOnly: false,
  });
  // The pictures are let go when the view closes or its tab is hidden (a pair is ~46 MB at DPR 2).
  useEffect(() => {
    const layers = linkLayersRef.current;
    const release = (): void => {
      if (layers.idleJob) (window.cancelIdleCallback ?? window.clearTimeout)(layers.idleJob);
      layers.idleJob = 0;
      layers.key = "";
      layers.idle = null;
      layers.faded = null;
      layers.spare = [];
    };
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") release();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      release();
    };
  }, []);
  const onFramePre = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number): void => {
      if (!workerGraphRef.current || workerRunning.current || gestureRef.current) return;
      const transform = ctx.getTransform();
      const dpr = window.devicePixelRatio || 1;
      const { width, height } = ctx.canvas;
      const layers = linkLayersRef.current;
      // Memory cap: above ~8 M device pixels (a large window at DPR 2) only the resting picture is kept;
      // while a node is hovered, the links are drawn live (see linkVisible), as before this cache.
      layers.idleOnly = width * height > LINK_LAYER_MAX_PIXELS;
      const key = linkLayerKey({
        transform,
        width,
        height,
        // #55nncqiu: during a big drag the resting picture is frozen (one key for the drag).
        positions: bigDragRef.current ? -bigDragRef.current.token : positionsRef.current,
        // #yy347xgi (4): the spotlight (a search shown in context) colours the links, so it's part of the key.
        data: linkLayerData(graphDataVersionRef.current, spotlightVersionRef.current),
        style: linkLayerStyle(linkPaint, dpr),
      });
      if (layers.key !== key) {
        if (layers.idleJob) (window.cancelIdleCallback ?? window.clearTimeout)(layers.idleJob);
        layers.idleJob = 0;
        // Reused, never more than two bitmaps alive (the idle and the faded picture).
        for (const old of [layers.idle, layers.faded]) if (old && layers.spare.length < 2) layers.spare.push(old);
        layers.key = key;
        layers.idle = null;
        layers.faded = null;
      }
      const build = (color: string): HTMLCanvasElement => {
        const layer = layers.spare.pop() ?? document.createElement("canvas");
        if (layer.width !== width) layer.width = width;
        if (layer.height !== height) layer.height = height;
        const lctx = layer.getContext("2d")!;
        lctx.setTransform(1, 0, 0, 1, 0, 0);
        lctx.clearRect(0, 0, width, height);
        lctx.setTransform(transform);
        // #znabmb8n: the links as typed index pairs, once per data version.
        const version = graphDataVersionRef.current;
        if (linkIndexRef.current.version !== version) {
          const data = graphDataRef.current;
          linkIndexRef.current = {
            version,
            index: buildLinkIndex(data.nodes as never, data.links as unknown as LayerLink[], (link) =>
              linkDashFor(endpointId(link.target as Parameters<typeof endpointId>[0])) !== null,
            ),
          };
        }
        const index = linkIndexRef.current.index!;
        const view = visibleGraphRect(transform, width, height);
        const spot = spotlightRef.current;
        // #yy347xgi (4): with a spotlight, the resting picture is every link faded, then the links between matches
        // in the idle colour (the hover picture stays all faded, as before).
        // Each link once: the faded pass leaves out the links between matches (@opus-editor), so they aren't heavier.
        const masks = spot && color === linkPaint.idle ? spotlightMask(index, spot) : null;
        // #55nncqiu: while a drag moves a group, the picture leaves out the group's links (drawn live below).
        const still = bigDragRef.current?.outside;
        const keep = (mask: Uint8Array | undefined): Uint8Array | undefined =>
          still ? (mask ? mask.map((bit, i) => bit & still[i]!) : still) : mask;
        const first = keep(masks?.outside);
        paintRestingLinks(lctx, index, {
          color: masks ? linkPaint.faded : color,
          widthCss: restingLinkWidth(dpr),
          scale,
          dash: GHOST_LINK_DASH,
          // Only what can show: zoomed in, most links lie wholly outside the view.
          view,
          ...(first ? { only: first } : {}),
        });
        if (masks) paintRestingLinks(lctx, index, { color, widthCss: restingLinkWidth(dpr), scale, dash: GHOST_LINK_DASH, view, only: keep(masks.within)! });
        return layer;
      };
      const faded = hoveredRef.current !== null;
      if (faded && layers.idleOnly && !bigDragRef.current) return;
      let layer = faded ? layers.faded : layers.idle;
      if (!layer) {
        layer = build(faded ? linkPaint.faded : linkPaint.idle);
        if (faded) layers.faded = layer;
        else layers.idle = layer;
      }
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(layer, 0, 0);
      ctx.restore();
      // #55nncqiu: the moving group's links, live, in one batch on top of the frozen picture.
      const big = bigDragRef.current;
      if (big) {
        paintRestingLinks(ctx, currentLinkIndex(), {
          color: faded ? linkPaint.faded : linkPaint.idle,
          widthCss: restingLinkWidth(dpr),
          scale,
          dash: GHOST_LINK_DASH,
          view: visibleGraphRect(transform, width, height),
          only: big.inside,
        });
      }
      // The faded picture, ahead of the first hover.
      if (!layers.faded && !layers.idleJob && !layers.idleOnly) {
        const wanted = key;
        const run = () => {
          layers.idleJob = 0;
          if (layers.key === wanted && !layers.faded) layers.faded = build(linkPaint.faded);
        };
        layers.idleJob = window.requestIdleCallback ? window.requestIdleCallback(run, { timeout: 2000 }) : window.setTimeout(run, 50);
      }
    },
    [linkPaint],
  );
  /**
   * #xb4b54gr with #pifuz5zs: the cluster areas first, so they sit **under** the links (the cached link picture
   * on a big graph, force-graph's own link pass otherwise); the areas move with the layout and a drag, so they're
   * drawn live every frame, never cached.
   */
  const onFramePreWithClusters = useCallback(
    (ctx: CanvasRenderingContext2D, scale: number): void => {
      drawClusters(ctx, scale);
      onFramePre(ctx, scale);
    },
    [drawClusters, onFramePre],
  );

  const linkColor = useCallback(
    (link: LinkObject<CanvasNode, GraphLink>) => {
      return linkColorFor(endpointId(link.source), endpointId(link.target), hoveredId, linkPaint, spotlight);
    },
    [linkPaint, hoveredId, spotlight],
  );

  const linkWidth = useCallback(
    (link: LinkObject<CanvasNode, GraphLink>) =>
      linkWidthFor(endpointId(link.source), endpointId(link.target), hoveredId, window.devicePixelRatio),
    [hoveredId],
  );

  const linkLineDash = useCallback(
    (link: LinkObject<CanvasNode, GraphLink>) =>
      linkDashFor(endpointId(link.target)),
    [],
  );

  // #5n2p7phw: the canvas from the keyboard. Positions are read on screen (what the user sees), from the same nodes
  // the drawing uses; moves go through the hover state, so the drawing and the link picture need nothing new.
  const screenPoints = (): Array<{ id: string; x: number; y: number }> => {
    const graph = graphRef.current;
    if (!graph) return [];
    const points: Array<{ id: string; x: number; y: number }> = [];
    // With "Show the rest", the keys walk only the matches (the rest is dimmed), @lead.
    const only = spotlightRef.current;
    for (const node of nodesRef.current as PositionedNode[]) {
      if (!Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
      if (only && !only.has(node.id)) continue;
      const point = graph.graph2ScreenCoords(node.x as number, node.y as number);
      points.push({ id: node.id, x: point.x, y: point.y });
    }
    return points;
  };
  const startNode = (): string | null => {
    const only = spotlightRef.current;
    const ids = new Set((nodesRef.current as PositionedNode[]).map((node) => node.id).filter((id) => !only || only.has(id)));
    for (const id of [highlightId, centerId]) if (id && ids.has(id)) return id;
    let best: string | null = null;
    let most = -1;
    for (const node of nodesRef.current as CanvasNode[]) {
      if (!ids.has(node.id)) continue;
      const count = "linkCount" in node ? (node as GraphNode).linkCount : (node as GhostNode).refCount ?? 0;
      if (count > most) {
        most = count;
        best = node.id;
      }
    }
    return best;
  };
  /** What the live region says for a node: "Basil, pinned, 16 links, #garden" (#9ig2rdw5). */
  const spokenFor = (id: string): string => {
    const style = nodeStylesRef.current.get(id);
    if (!style) return "";
    if (!pinsRef.current?.positions.has(id)) return style.spoken;
    return `${style.spokenTitle}, ${t("graph.pinnedSpoken")}${style.spoken.slice(style.spokenTitle.length)}`;
  };
  const focusNode = (id: string, keepCursor = false): void => {
    setKeyboardId(id);
    if (!keepCursor) neighbourCursor.current = null;
    announce(spokenFor(id));
    // The view follows: a node off screen (or near its edge) is brought in, as the user's own view.
    const graph = graphRef.current;
    const node = (nodesRef.current as PositionedNode[]).find((candidate) => candidate.id === id);
    if (!graph || node?.x === undefined || node.y === undefined) return;
    const point = graph.graph2ScreenCoords(node.x, node.y);
    const { width, height } = sizeRef.current;
    const margin = KEYBOARD_EDGE_PX;
    if (point.x < margin || point.y < margin || point.x > width - margin || point.y > height - margin) {
      stopCameraAnimation();
      userViewRef.current = true;
      graph.centerAt(node.x, node.y, reducedMotion ? 0 : 250);
    }
  };
  /** Keyboard mode: the node focus, its ring and the announcements. */
  const startKeyboard = (): void => {
    setKeyboardFocus(true);
    const only = spotlightRef.current;
    const keep = keyboardId && nodeStylesRef.current.has(keyboardId) && (!only || only.has(keyboardId));
    const id = keep ? keyboardId : startNode();
    if (id) focusNode(id);
  };
  const onCanvasFocus = (event: React.FocusEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return;
    // A click focuses the canvas too: only a keyboard focus starts keyboard mode (no ring after every click).
    if (event.currentTarget.matches(":focus-visible")) startKeyboard();
  };
  const onCanvasKey = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey) return;
    // Keys by position where layouts differ (a ru layout types х/ъ on [ ]), @opus-editor.
    // Only a non-Latin letter falls back to the position: a German "+" or a French "$" sits where US has "]", and
    // must stay itself (here "+" zooms).
    const code = event.nativeEvent.code;
    const nonLatinLetter = /^\p{L}$/u.test(event.key) && !/^[a-z]$/i.test(event.key);
    const bracket =
      event.key === "]" || (nonLatinLetter && code === "BracketRight") ? "]" : event.key === "[" || (nonLatinLetter && code === "BracketLeft") ? "[" : null;
    const zoomIn = event.key === "+" || event.key === "=" || code === "NumpadAdd";
    // "-" itself (or the numpad's): the Minus key types «ß» or «)» on German or French layouts.
    const zoomOut = event.key === "-" || code === "NumpadSubtract";
    const fitKey = event.key === "0" || code === "Digit0" || code === "Numpad0";
    // #9ig2rdw5: P pins or unpins the focused page; by layoutKey, so a ru layout's «з» works too (@opus-editor).
    const pinKey = !event.shiftKey && layoutKey(event.nativeEvent) === "p";
    const menuKey = event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey);
    const moveKey = Boolean(bracket) || event.key.startsWith("Arrow") || event.key === "Enter";
    // The first move key after a click on the canvas starts keyboard mode on the start node.
    if (!keyboardFocus && moveKey) {
      event.preventDefault();
      startKeyboard();
      return;
    }
    const graph = graphRef.current;
    const current = keyboardId;
    const arrows: Record<string, ArrowDirection> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
    if (arrows[event.key] && current) {
      event.preventDefault();
      const points = screenPoints();
      const from = points.find((point) => point.id === current);
      const next = from ? nearestInDirection(from, points, arrows[event.key]!) : null;
      if (next) focusNode(next);
      return;
    }
    if (bracket && current) {
      event.preventDefault();
      // Still stepping round the same node (the focus is where the last step landed)? Else this node is the centre.
      const cursor = neighbourCursor.current;
      const anchor = cursor && cursor.landed === current ? cursor.of : current;
      const points = screenPoints();
      const center = points.find((point) => point.id === anchor);
      const around = neighbourIds(links, anchor);
      // points are already the matches only, with "Show the rest" on.
      const ring = center ? clockwiseNeighbours(center, points.filter((point) => around.has(point.id))) : [];
      if (ring.length === 0) return;
      const at = cursor && cursor.of === anchor && cursor.landed === current ? cursor.at : -1;
      const step = bracket === "]" ? 1 : -1;
      const index = at === -1 ? (step === 1 ? 0 : ring.length - 1) : (at + step + ring.length) % ring.length;
      const target = ring[index]!;
      neighbourCursor.current = { of: anchor, at: index, landed: target };
      focusNode(target, true);
      return;
    }
    if (event.key === "Enter" && current) {
      event.preventDefault();
      const node = (nodesRef.current as CanvasNode[]).find((candidate) => candidate.id === current);
      if (node) handleNodeClickRef.current(node);
      return;
    }
    const pinsNow = pinsRef.current;
    if (pinKey && current && pinsNow) {
      event.preventDefault();
      const node = (nodesRef.current as PositionedNode[]).find((candidate) => candidate.id === current);
      if (pinsNow.positions.has(current)) {
        pinsNow.unpin(current);
        announce(t("graph.unpinnedSpoken", { title: nodeStylesRef.current.get(current)?.spokenTitle ?? current }));
      } else if (node?.x !== undefined && node.y !== undefined) {
        pinsNow.pin(current, node.x, node.y);
        announce(t("graph.pinnedNowSpoken", { title: nodeStylesRef.current.get(current)?.spokenTitle ?? current }));
      }
      return;
    }
    // #9ig2rdw5: the page menu from the keyboard (Shift+F10 / the menu key), next to the focused page.
    if (menuKey && current && pinsNow && graph) {
      event.preventDefault();
      const node = (nodesRef.current as PositionedNode[]).find((candidate) => candidate.id === current);
      const box = containerRef.current?.getBoundingClientRect();
      if (node?.x !== undefined && node.y !== undefined && box) {
        const point = graph.graph2ScreenCoords(node.x, node.y);
        setNodeMenu({ id: current, x: box.left + point.x + 12, y: box.top + point.y + 12, fromKeyboard: true });
      }
      return;
    }
    if ((zoomIn || zoomOut) && graph) {
      event.preventDefault();
      stopCameraAnimation();
      userViewRef.current = true;
      const k = graph.zoom();
      graph.zoom(zoomOut ? Math.max(0.06, k / 1.5) : Math.min(8, k * 1.5), reducedMotion ? 0 : 200);
      const node = (nodesRef.current as PositionedNode[]).find((candidate) => candidate.id === current);
      if (node?.x !== undefined && node.y !== undefined) graph.centerAt(node.x, node.y, reducedMotion ? 0 : 200);
      return;
    }
    if (fitKey) {
      event.preventDefault();
      fitView(reducedMotion ? 0 : 300, "keyboard");
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setKeyboardFocus(false);
      // A move's pending announcement mustn't speak after leaving (@opus-editor).
      if (spokenTimer.current !== null) window.clearTimeout(spokenTimer.current);
      spokenTimer.current = null;
      setSpoken("");
      if (onLeave) onLeave();
      else event.currentTarget.blur();
    }
  };

  return (
    <div className="graph-canvas-wrap">
      {showControls ? (
        <div className="graph-controls" role="group" aria-label={t("graph.controls")}>
          <button
            type="button"
            className="graph-control"
            data-testid="graph-zoom-out"
            aria-label={t("board.zoomOut")}
            onClick={() => {
              const graph = graphRef.current;
              userViewRef.current = true;
              stopCameraAnimation();
              if (graph) graph.zoom(Math.max(0.06, graph.zoom() / 1.5), 200);
            }}
          >
            −
          </button>
          <button
            type="button"
            className="graph-control"
            data-testid="graph-fit"
            aria-label={t("graph.fitLabel")}
            onClick={() => fitView(300, "button")}
          >
            {t("board.fit")}
          </button>
          <button
            type="button"
            className="graph-control"
            data-testid="graph-zoom-in"
            aria-label={t("board.zoomIn")}
            onClick={() => {
              const graph = graphRef.current;
              userViewRef.current = true;
              stopCameraAnimation();
              if (graph) graph.zoom(Math.min(8, graph.zoom() * 1.5), 200);
            }}
          >
            +
          </button>
        </div>
      ) : null}

      <div
        ref={containerRef}
        className={arranging === null ? "graph-canvas" : "graph-canvas graph-canvas--arranging"}
        data-testid={testId}
        data-graph-ready={ready ? "true" : "false"}
        data-graph-fit={String(fitGeneration)}
        data-graph-fit-reason={fitReason}
        data-graph-engine={engineStopped ? "stopped" : "running"}
        data-graph-layout={engine.worker ? "worker" : "engine"}
        data-graph-forces-runs={String(forcesRuns)}
        data-graph-weightless={weightless ? "true" : "false"}
        data-graph-arranging={arranging === null ? undefined : "true"}
        // #5n2p7phw: one Tab stop; the keys go to the canvas while it has the focus (see onCanvasKey).
        role="application"
        aria-roledescription={t("graph.roleDescription")}
        aria-label={ariaLabel}
        aria-describedby={hintId}
        tabIndex={0}
        onFocus={onCanvasFocus}
        onBlur={(event) => {
          if (event.target !== event.currentTarget) return;
          setKeyboardFocus(false);
          if (spokenTimer.current !== null) window.clearTimeout(spokenTimer.current);
          spokenTimer.current = null;
        }}
        onKeyDown={onCanvasKey}
        data-graph-focused={keyboardRingId ?? undefined}
      >
        <p id={hintId} className="visually-hidden">
          {t("graph.keysHint")}
        </p>
        <div className="visually-hidden" aria-live="polite" data-testid={`${testId}-spoken`}>
          {keyboardFocus ? spoken : ""}
        </div>
        {size.width > 0 && size.height > 0 ? (
          <ForceGraph2D<CanvasNode, GraphLink>
            ref={graphRef}
            width={size.width}
            height={size.height}
            graphData={graphData}
            nodeId="id"
            backgroundColor="transparent"
            nodeVisibility={hideBuiltInNodes}
            onRenderFramePost={onFramePost}
            linkVisibility={engine.worker ? linkVisible : true}
            onRenderFramePre={onFramePreWithClusters}
            onZoom={markGesture}
            linkColor={linkColor}
            linkWidth={linkWidth}
            linkLineDash={linkLineDash}
            onEngineStop={handleEngineStop}
            onEngineTick={onEngineTick}
            cooldownTicks={continuousDrift ? Number.POSITIVE_INFINITY : engine.cooldownTicks}
            cooldownTime={continuousDrift ? Number.POSITIVE_INFINITY : 15000}
            warmupTicks={engine.warmupTicks}
            d3AlphaDecay={reducedMotion ? 0.1 : 0.03}
            d3VelocityDecay={0.38}
            minZoom={0.06}
            maxZoom={8}
            enablePointerInteraction={false}
            enableNodeDrag={false}
          />
        ) : null}
        <div ref={tooltipRef} className="graph-tooltip" role="presentation" hidden>
          <strong ref={tooltipTitleRef} className="graph-tooltip-title" />
          <span ref={tooltipDetailRef} className="graph-tooltip-detail" />
        </div>
        {nodeMenu && pins ? (
          <GraphNodeMenu
            title={nodeStyles.get(nodeMenu.id)?.label ?? nodeMenu.id}
            pinned={pins.positions.has(nodeMenu.id)}
            x={nodeMenu.x}
            y={nodeMenu.y}
            onClose={closeNodeMenu}
            onOpen={() => {
              const node = nodesRef.current.find((candidate) => candidate.id === nodeMenu.id);
              if (node) handleNodeClickRef.current(node as PositionedNode);
            }}
            onTogglePin={() => {
              const node = nodesRef.current.find((candidate) => candidate.id === nodeMenu.id) as PositionedNode | undefined;
              if (pins.positions.has(nodeMenu.id)) pins.unpin(nodeMenu.id);
              else if (node?.x !== undefined && node.y !== undefined) pins.pin(nodeMenu.id, node.x, node.y);
            }}
          />
        ) : null}
        {arranging !== null ? <div className="graph-arranging-veil" aria-hidden="true" /> : null}
        {arranging !== null ? (
          <div className="graph-arranging" role="status" data-testid="graph-arranging">
            {arranging > 0 ? t("graph.arrangingProgress", { percent: Math.round(arranging * 100) }) : t("graph.arranging")}
          </div>
        ) : null}
      </div>
    </div>
  );
}
