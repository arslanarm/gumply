/**
 * #g95wkd9y: the graph's force layout, as plain data in and positions out, so
 * it can run in a Web Worker for big graphs (layout-worker.ts) and be counted
 * in tests. The forces and settings are the ones GraphCanvas gives
 * force-graph for small graphs: the same picture, off the main thread.
 *
 * A 10,000-node vault costs about 110 ms per tick (mostly the many-body
 * charge): 40 synchronous warm-up ticks were ~18 s on a slow laptop before the
 * graph painted at all, and the 140 cool-down ticks then ran one per frame.
 */
import { DEFAULT_GRAPH_FORCES, GRAPH_FORCE_KEYS, isDefaultGraphForces, type GraphForces } from "@gumply/core";
import { forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force-3d";

/** Above this many nodes the layout runs in a worker (and force-graph's engine is off). */
export const LAYOUT_WORKER_THRESHOLD = 1500;

/**
 * #5gui4ery: above this many nodes Weightless keeps the soft boundary but not
 * the continuous drift: ticking thousands of nodes every frame would cost more
 * CPU than the float is worth.
 */
export const DRIFT_MAX_NODES = 600;

/**
 * Up to this many nodes the worker streams positions as it goes. Above it
 * (@lead, #g95wkd9y), every repaint costs ~2 s on a slow laptop, so the graph
 * is drawn once, when it has settled: the page stays responsive meanwhile,
 * behind a dimmed start layout and an "Arranging the graph…" status.
 */
export const STREAM_MAX_NODES = 5000;

/** Whether positions are streamed while the layout runs (else: once, when settled). */
export function streamsPositions(count: number, reducedMotion: boolean): boolean {
  return !reducedMotion && count <= STREAM_MAX_NODES;
}

/**
 * N6 (#9x4duwmg): the charge's Barnes–Hut accuracy. d3's default (0.9) up to
 * STREAM_MAX_NODES, so those graphs look exactly as before; above it a coarser
 * 1.2, which on the 10k vault halves the layout (16.9 → 8.7 s for its 180
 * ticks) with the same median link length and no more overlap.
 */
export function chargeTheta(count: number): number {
  return count > STREAM_MAX_NODES ? 1.2 : 0.9;
}

/** The settings GraphCanvas uses (link spring, charge reach, decay). */
export const LAYOUT_SETTINGS = {
  linkDistance: 52,
  linkStrength: 0.45,
  chargeDistanceMax: 1400,
  alphaDecay: 0.03,
  alphaDecayReduced: 0.1,
  velocityDecay: 0.38,
  /** force-graph's warm-up + cool-down ticks (40 + 140; reduced motion 90 + 2). */
  maxTicks: 180,
  maxTicksReduced: 92,
  alphaMin: 0.001,
} as const;

/** What one layout run needs, as transferable arrays. */
export interface LayoutInput {
  /** Starting positions; NaN where a node has none yet (d3 places it). */
  x: Float32Array;
  y: Float32Array;
  /** Links as index pairs into the node arrays: [s0, t0, s1, t1, …]. */
  links: Uint32Array;
  /** A node held at the origin (the local graph's page), or -1. */
  pinned: number;
  /**
   * #9ig2rdw5: 1 for a node the user pinned: it stays at its x/y and the rest is laid out around it. Absent (or
   * empty) when nothing is pinned.
   */
  fixed?: Uint8Array;
  chargeStrength: number;
  /** The charge's reach (#5gui4ery: shorter while Weightless, so clusters stop pushing once apart). */
  chargeDistanceMax: number;
  centerStrengthX: number;
  centerStrengthY: number;
  /** A link's spring and resting length (#nadk3urm: with the Forces applied). */
  linkStrength: number;
  linkDistance: number;
  /** #5gui4ery: Weightless's soft boundary (0 = none) and gentle drift (0 = none). */
  boundaryRadius: number;
  boundaryStrength: number;
  driftStrength: number;
  reducedMotion: boolean;
  /** Post positions as the layout runs (else only progress, then the settled layout). */
  stream: boolean;
  /** #xb4b54gr: per node, its cluster (-1 = none); absent or empty = no cluster force. */
  cluster?: Int32Array;
  /**
   * #xb4b54gr: links-mode clusters are computed in the worker for big graphs
   * (Louvain takes ~0.3–0.5 s at 10k): the node ids (for the fixed order) and
   * which nodes are pages. The worker posts the clusters back before laying out.
   */
  clusterLinks?: { ids: string[]; clusterable: Uint8Array };
}

/**
 * #xb4b54gr: how firmly a cluster's pages are pulled to its centre, clusters
 * pushed apart, and links between clusters relaxed. In a connected web (35% of
 * links across groups) the links pull the groups into one hairball: at full
 * strength 28% of graded300's area lies under two hulls; with links across
 * groups at 0.2 and a pull of 0.1, none does, and every page sits nearest its
 * own group's centre (task thread). Links are still drawn as they are.
 */
export const CLUSTER_FORCE = {
  pull: 0.1,
  push: 0.3,
  /** Room kept between two clusters' areas (graph units). */
  gap: 150,
  /** A link's strength between two different shaded clusters, × the usual strength. */
  crossLink: 0.2,
} as const;

/**
 * #xb4b54gr: a link's strength factor: CLUSTER_FORCE.crossLink between two
 * different shaded clusters, else 1 (@graph-dev's review). Links to loose
 * pages keep their strength, and with no shaded clusters every factor is 1,
 * so such a vault lays out exactly as without clustering.
 */
export function clusterLinkFactor(a: number, b: number): number {
  return a >= 0 && b >= 0 && a !== b ? CLUSTER_FORCE.crossLink : 1;
}

/** A link end as d3 hands it: the node once resolved, its index before. */
const indexOf = (end: { index?: number } | number): number => (typeof end === "number" ? end : (end.index ?? -1));

/**
 * #xb4b54gr with #nadk3urm: the worker's link strength. `base` is forceStrengths' (the "Link force"
 * multiplier already in it); a link between two shaded clusters gets clusterLinkFactor on top, so
 * the two compose: at Link force 200 % a cross-cluster link is 2 × 0.45 × 0.2.
 */
export function clusteredLinkStrength(
  base: number,
  cluster: Int32Array | undefined,
  count: number,
): number | ((link: { source: { index?: number } | number; target: { index?: number } | number }) => number) {
  if (!cluster || cluster.length !== count) return base;
  return (link) => base * clusterLinkFactor(cluster[indexOf(link.source)] ?? -1, cluster[indexOf(link.target)] ?? -1);
}

interface ClusterForceNode {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
}

/**
 * #xb4b54gr: keeps each cluster together and the clusters apart, in O(N + C²)
 * per tick (C ≤ MAX_CLUSTERS): every node is pulled gently to its cluster's
 * centre, and two clusters whose areas overlap are pushed apart as wholes.
 * `clusterOf(node, i)` is read once, when the force is initialised.
 */
export function forceCluster<N extends ClusterForceNode>(
  clusterOf: (node: N, index: number) => number,
  tuning: { pull?: number; push?: number } = {},
) {
  const pullBase = tuning.pull ?? CLUSTER_FORCE.pull;
  const pushBase = tuning.push ?? CLUSTER_FORCE.push;
  let nodes: N[] = [];
  let of = new Int32Array(0);
  let count = 0;
  let cx = new Float64Array(0);
  let cy = new Float64Array(0);
  let size = new Float64Array(0);
  let spread = new Float64Array(0);
  let dvx = new Float64Array(0);
  let dvy = new Float64Array(0);
  const force = (alpha: number) => {
    if (count === 0) return;
    cx.fill(0);
    cy.fill(0);
    size.fill(0);
    spread.fill(0);
    dvx.fill(0);
    dvy.fill(0);
    for (let i = 0; i < nodes.length; i += 1) {
      const c = of[i]!;
      if (c < 0) continue;
      cx[c]! += nodes[i]!.x ?? 0;
      cy[c]! += nodes[i]!.y ?? 0;
      size[c]! += 1;
    }
    for (let c = 0; c < count; c += 1) {
      if (size[c]! > 0) {
        cx[c]! /= size[c]!;
        cy[c]! /= size[c]!;
      }
    }
    for (let i = 0; i < nodes.length; i += 1) {
      const c = of[i]!;
      if (c < 0) continue;
      const dx = (nodes[i]!.x ?? 0) - cx[c]!;
      const dy = (nodes[i]!.y ?? 0) - cy[c]!;
      spread[c]! += dx * dx + dy * dy;
    }
    // A cluster's reach: its pages' RMS distance from the centre, a little enlarged.
    // (The drawn area reaches about 2× the RMS, plus its padding: corePoints keeps pages out to 2.2× the median.)
    for (let c = 0; c < count; c += 1) spread[c] = size[c]! > 0 ? Math.sqrt(spread[c]! / size[c]!) * 2.1 + 28 : 0;
    for (let a = 0; a < count; a += 1) {
      if (size[a] === 0) continue;
      for (let b = a + 1; b < count; b += 1) {
        if (size[b] === 0) continue;
        let dx = cx[b]! - cx[a]!;
        let dy = cy[b]! - cy[a]!;
        let distance = Math.hypot(dx, dy);
        if (distance < 1e-6) {
          // Same centre: part them along a fixed direction, so the result stays deterministic.
          dx = 1;
          dy = 0;
          distance = 1;
        }
        const wanted = spread[a]! + spread[b]! + CLUSTER_FORCE.gap;
        if (distance >= wanted) continue;
        const shift = ((wanted - distance) / distance) * pushBase * alpha;
        // The smaller cluster moves more.
        const total = size[a]! + size[b]!;
        dvx[a]! -= dx * shift * (size[b]! / total);
        dvy[a]! -= dy * shift * (size[b]! / total);
        dvx[b]! += dx * shift * (size[a]! / total);
        dvy[b]! += dy * shift * (size[a]! / total);
      }
    }
    for (let i = 0; i < nodes.length; i += 1) {
      const c = of[i]!;
      if (c < 0) continue;
      const node = nodes[i]!;
      const pull = pullBase * alpha;
      node.vx = (node.vx ?? 0) + (cx[c]! - (node.x ?? 0)) * pull + dvx[c]!;
      node.vy = (node.vy ?? 0) + (cy[c]! - (node.y ?? 0)) * pull + dvy[c]!;
    }
  };
  force.initialize = (next: N[]) => {
    nodes = next;
    of = new Int32Array(next.length);
    count = 0;
    next.forEach((node, i) => {
      const c = clusterOf(node, i);
      of[i] = c;
      if (c + 1 > count) count = c + 1;
    });
    cx = new Float64Array(count);
    cy = new Float64Array(count);
    size = new Float64Array(count);
    spread = new Float64Array(count);
    dvx = new Float64Array(count);
    dvy = new Float64Array(count);
  };
  return force;
}

/**
 * #nadk3urm: a stable token for a set of forces, for effect dependencies and the
 * layout cache's key: "" at the defaults, so layouts kept before the Forces
 * existed keep their key, and going back to the defaults finds them again.
 */
export function forcesToken(forces: GraphForces | undefined): string {
  if (!forces || isDefaultGraphForces(forces)) return "";
  return GRAPH_FORCE_KEYS.map((key) => forces[key]).join(",");
}

export interface ForceStrengths {
  chargeStrength: number;
  /** The charge's reach (#5gui4ery: shorter while Weightless, so clusters stop pushing once apart). */
  chargeDistanceMax: number;
  centerStrengthX: number;
  centerStrengthY: number;
  linkStrength: number;
  linkDistance: number;
  /** #5gui4ery: Weightless's soft boundary (0 = none), and its gentle drift (0 = none). */
  boundaryRadius: number;
  boundaryStrength: number;
  driftStrength: number;
}

/**
 * Every force of a layout of `count` nodes: the one place both paths read them
 * (the worker's createLayout and force-graph's engine in GraphCanvas).
 * #nadk3urm: `forces` are the graph panel's multipliers; at 1 (the default)
 * every value is exactly the one used before the Forces existed.
 */
export function forceStrengths(
  count: number,
  options: {
    local: boolean;
    width: number;
    height: number;
    forces?: GraphForces;
    weightless?: boolean;
    reducedMotion?: boolean;
    /** #5gui4ery: the visible area in graph units, so the boundary keeps the picture in view (else size-based). */
    boundaryRadius?: number;
  },
): ForceStrengths {
  const forces = options.forces ?? DEFAULT_GRAPH_FORCES;
  const chargeStrength = (-60 - Math.min(180, count * 0.6)) * forces.repel;
  // Small vaults need a firmer centring pull; big vaults stay airy.
  const center = options.weightless ? 0 : (count <= 12 ? 0.22 : count <= 60 ? 0.16 : 0.12) * forces.center;
  let stretchX = 1;
  // Local graph: shape the layout like the (tall, narrow) panel (#z5abndiz).
  if (options.local && count >= 5) {
    const aspect = Math.min(2.5, Math.max(0.5, options.height / Math.max(1, options.width)));
    stretchX = aspect ** 0.35;
  }
  // #5gui4ery: Weightless has no centre pull; a very weak boundary beyond a
  // radius keeps unconnected pieces from drifting off forever, and small
  // graphs get the gentle drift. Reduced motion keeps the boundary, never the drift.
  const weightless = options.weightless === true;
  const boundaryRadius = !weightless ? 0 : (options.boundaryRadius ?? Math.min(8000, 400 + Math.sqrt(count) * 160));
  const driftStrength = weightless && !options.reducedMotion && count <= DRIFT_MAX_NODES ? 0.24 : 0;
  return {
    chargeStrength,
    chargeDistanceMax: weightless ? 600 : LAYOUT_SETTINGS.chargeDistanceMax,
    centerStrengthX: center * stretchX,
    centerStrengthY: center / stretchX,
    linkStrength: LAYOUT_SETTINGS.linkStrength * forces.linkStrength,
    linkDistance: LAYOUT_SETTINGS.linkDistance * forces.linkDistance,
    boundaryRadius,
    boundaryStrength: weightless ? 0.2 : 0,
    driftStrength,
  };
}

interface SimNode {
  index?: number;
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  fx?: number | null;
  fy?: number | null;
}

/** A custom d3 force: called with alpha every tick, and given the nodes once. */
export type NodeForce = ((alpha: number) => void) & { initialize(nodes: SimNode[]): void };

function customForce(tick: (nodes: SimNode[]) => void): NodeForce {
  let nodes: SimNode[] = [];
  const force: NodeForce = () => tick(nodes);
  force.initialize = (next) => {
    nodes = next;
  };
  return force;
}

const isHeld = (node: SimNode): boolean => node.fx !== null && node.fx !== undefined && node.fy !== null && node.fy !== undefined;

/**
 * #5gui4ery: Weightless's soft boundary: beyond `radius`, a very weak pull
 * back towards the origin keeps unconnected clusters and orphans from drifting
 * off forever. Deliberately not scaled by alpha, so it still holds once the
 * layout's alpha has decayed and the dots are only drifting.
 */
export function boundaryForce(
  radius: number | (() => number),
  strength: number,
  center: () => { x: number; y: number } = () => ({ x: 0, y: 0 }),
): NodeForce {
  return customForce((nodes) => {
    const limit = typeof radius === "function" ? radius() : radius;
    if (!(limit > 0)) return;
    const middle = center();
    // #5gui4ery: a soft ramp, not a wall: nothing inside 65 % of the radius,
    // then a smooth increase so clusters settle short of the edge instead of
    // flattening against it.
    const inner = limit * 0.65;
    for (const node of nodes) {
      if (isHeld(node) || node.x === undefined || node.y === undefined) continue;
      const dx = node.x - middle.x;
      const dy = node.y - middle.y;
      const distance = Math.hypot(dx, dy);
      if (distance <= inner) continue;
      const t = Math.min(1, (distance - inner) / (limit - inner));
      const ramp = t * t * (3 - 2 * t);
      const pull = strength * ramp * Math.max(1, distance / limit);
      node.vx = (node.vx ?? 0) - dx * (pull / distance);
      node.vy = (node.vy ?? 0) - dy * (pull / distance);
    }
  });
}

/**
 * #5gui4ery: the gentle drift: every free node gets a small persistent
 * velocity that slowly turns, so the dots float instead of jittering. Also not
 * scaled by alpha, so it keeps going after the layout has cooled; pinned pages
 * (fx/fy) are left exactly where the user put them.
 */
export function driftForce(strength: number, active: () => boolean = () => true, intensity: () => number = () => 1): NodeForce {
  const headings = new WeakMap<SimNode, { vx: number; vy: number }>();
  return customForce((nodes) => {
    if (!active()) return;
    const scale = intensity();
    if (scale <= 0) return;
    for (const node of nodes) {
      if (isHeld(node) || node.x === undefined || node.y === undefined) continue;
      let heading = headings.get(node);
      if (!heading) {
        const angle = Math.random() * Math.PI * 2;
        heading = { vx: Math.cos(angle) * strength, vy: Math.sin(angle) * strength };
        headings.set(node, heading);
      } else {
        // A slow random turn keeps the float from becoming a straight line.
        const turn = (Math.random() - 0.5) * 0.12;
        const cos = Math.cos(turn);
        const sin = Math.sin(turn);
        const vx = heading.vx * cos - heading.vy * sin;
        heading.vy = heading.vx * sin + heading.vy * cos;
        heading.vx = vx;
      }
      node.vx = (node.vx ?? 0) + heading.vx * scale;
      node.vy = (node.vy ?? 0) + heading.vy * scale;
    }
  });
}

/** A running layout: `tick()` advances one step and says whether it has settled. */
export interface Layout {
  tick(): boolean;
  readonly ticks: number;
  /** How far along it is, 0–1 (an estimate from the ticks run; 1 once settled). */
  progress(): number;
  /** Current positions, written into the given arrays (or new ones). */
  positions(x?: Float32Array, y?: Float32Array): { x: Float32Array; y: Float32Array };
}

export function createLayout(input: LayoutInput): Layout {
  const count = input.x.length;
  const nodes: SimNode[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const node: SimNode = { index: i };
    if (Number.isFinite(input.x[i]) && Number.isFinite(input.y[i])) {
      node.x = input.x[i];
      node.y = input.y[i];
    }
    nodes[i] = node;
  }
  if (input.fixed && input.fixed.length === count) {
    for (let i = 0; i < count; i += 1) {
      const node = nodes[i]!;
      if (input.fixed[i] && node.x !== undefined && node.y !== undefined) {
        node.fx = node.x;
        node.fy = node.y;
      }
    }
  }
  if (input.pinned >= 0 && input.pinned < count) {
    nodes[input.pinned]!.fx = 0;
    nodes[input.pinned]!.fy = 0;
  }
  const links: Array<{ source: number; target: number }> = [];
  for (let i = 0; i + 1 < input.links.length; i += 2) {
    const source = input.links[i]!;
    const target = input.links[i + 1]!;
    if (source < count && target < count && source !== target) links.push({ source, target });
  }
  const s = LAYOUT_SETTINGS;
  const simulation = forceSimulation(nodes, 2)
    .stop()
    .alphaMin(s.alphaMin)
    .alphaDecay(input.reducedMotion ? s.alphaDecayReduced : s.alphaDecay)
    .velocityDecay(s.velocityDecay)
    .force(
      "link",
      forceLink(links)
        .id((node: SimNode) => node.index)
        .distance(input.linkDistance)
        .strength(clusteredLinkStrength(input.linkStrength, input.cluster, count)),
    )
    .force("charge", forceManyBody().strength(input.chargeStrength).distanceMax(input.chargeDistanceMax).theta(chargeTheta(count)));
  // #5gui4ery: Weightless has no centre force at all (and no x/y force object);
  // a soft boundary replaces it, and the drift keeps small graphs floating.
  if (input.centerStrengthX !== 0) simulation.force("x", forceX(0).strength(input.centerStrengthX));
  if (input.centerStrengthY !== 0) simulation.force("y", forceY(0).strength(input.centerStrengthY));
  if (input.boundaryRadius > 0) simulation.force("boundary", boundaryForce(input.boundaryRadius, input.boundaryStrength) as never);
  if (input.driftStrength > 0) simulation.force("drift", driftForce(input.driftStrength) as never);
  const cluster = input.cluster;
  if (cluster && cluster.length === count && cluster.some((c) => c >= 0)) {
    simulation.force("cluster", forceCluster<SimNode>((_node, i) => cluster[i] ?? -1));
  }
  const maxTicks = input.reducedMotion ? s.maxTicksReduced : s.maxTicks;
  let ticks = 0;
  return {
    tick(): boolean {
      if (ticks >= maxTicks || simulation.alpha() < s.alphaMin) return true;
      simulation.tick();
      ticks += 1;
      return ticks >= maxTicks || simulation.alpha() < s.alphaMin;
    },
    get ticks() {
      return ticks;
    },
    progress() {
      if (ticks >= maxTicks || simulation.alpha() < s.alphaMin) return 1;
      // Alpha decays geometrically to alphaMin; the tick cap may come first.
      const byAlpha = Math.log(Math.max(simulation.alpha(), s.alphaMin)) / Math.log(s.alphaMin);
      return Math.min(1, Math.max(ticks / maxTicks, byAlpha));
    },
    positions(x = new Float32Array(count), y = new Float32Array(count)) {
      for (let i = 0; i < count; i += 1) {
        x[i] = nodes[i]!.x ?? 0;
        y[i] = nodes[i]!.y ?? 0;
      }
      return { x, y };
    },
  };
}

/**
 * The worker's input for the drawn nodes and links: their current positions
 * (so a graph that crosses the threshold, or a re-run after a filter change,
 * continues from where it is instead of jumping) and links as index pairs.
 */
export function layoutInputFor(
  nodes: ReadonlyArray<{ id: string; x?: number; y?: number; fx?: number | null; fy?: number | null }>,
  links: ReadonlyArray<{ source: string; target: string }>,
  options: {
    centerId: string | null;
    width: number;
    height: number;
    reducedMotion: boolean;
    forces?: GraphForces;
    weightless?: boolean;
    boundaryRadius?: number;
    cluster?: Int32Array;
  },
): LayoutInput {
  const index = new Map<string, number>();
  const x = new Float32Array(nodes.length);
  const y = new Float32Array(nodes.length);
  // #9ig2rdw5: pages the user pinned (fx/fy set) are fixed where they are pinned.
  let fixed: Uint8Array | undefined;
  nodes.forEach((node, i) => {
    index.set(node.id, i);
    const held = options.centerId === null && Number.isFinite(node.fx) && Number.isFinite(node.fy);
    if (held) {
      fixed ??= new Uint8Array(nodes.length);
      fixed[i] = 1;
    }
    x[i] = held ? (node.fx as number) : Number.isFinite(node.x) ? (node.x as number) : Number.NaN;
    y[i] = held ? (node.fy as number) : Number.isFinite(node.y) ? (node.y as number) : Number.NaN;
  });
  const pairs = new Uint32Array(links.length * 2);
  let used = 0;
  for (const link of links) {
    const source = index.get(link.source);
    const target = index.get(link.target);
    if (source === undefined || target === undefined) continue;
    pairs[used++] = source;
    pairs[used++] = target;
  }
  return {
    x,
    y,
    links: pairs.subarray(0, used),
    pinned: options.centerId === null ? -1 : (index.get(options.centerId) ?? -1),
    ...(fixed ? { fixed } : {}),
    ...forceStrengths(nodes.length, {
      local: options.centerId !== null,
      width: options.width,
      height: options.height,
      forces: options.forces,
      weightless: options.weightless,
      reducedMotion: options.reducedMotion,
      boundaryRadius: options.boundaryRadius,
    }),
    reducedMotion: options.reducedMotion,
    stream: streamsPositions(nodes.length, options.reducedMotion),
    ...(options.cluster && options.cluster.length === nodes.length ? { cluster: options.cluster } : {}),
  };
}

/** force-graph's own engine for a graph of `count` nodes: off when the worker lays it out. */
export function engineTicks(count: number, reducedMotion: boolean): { warmupTicks: number; cooldownTicks: number; worker: boolean } {
  if (count > LAYOUT_WORKER_THRESHOLD) return { warmupTicks: 0, cooldownTicks: 0, worker: true };
  return reducedMotion ? { warmupTicks: 90, cooldownTicks: 2, worker: false } : { warmupTicks: 40, cooldownTicks: 140, worker: false };
}

/**
 * How often positions are posted: every repaint of a big graph is costly on
 * the main thread (10k nodes, 120k links), so the bigger the graph, the
 * fewer the updates: 100 ms at the threshold, up to 1 s at 10,000 nodes.
 */
export function postInterval(count: number): number {
  return Math.min(1000, Math.max(100, Math.round(count / 10)));
}
