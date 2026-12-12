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

/** d3-force-3d's random source (lcg.js), so coincident points are jiggled exactly as d3 jiggles them. */
function lcg(): () => number {
  let s = 1;
  return () => (s = (1664525 * s + 1013904223) % 4294967296) / 4294967296;
}

const NONE = 0xffffffff;
/** Points this close are kept in one leaf rather than split further (d3 splits until float precision runs out). */
const MAX_DEPTH = 52;

/**
 * #fmfqarnm: the many-body force's quadtree in flat arrays, rebuilt every tick
 * with d3-quadtree's semantics: the same root square (from the floored minimum,
 * doubled until it holds every point), the same child order, coincident points
 * in one leaf (the newest first), and d3-force's accumulate (a leaf's charge at
 * its point; an internal cell's at the charge-weighted centre of its children).
 */
class QuadTree {
  count = 0;
  private capacity = 0;
  x0 = new Float64Array(0);
  y0 = new Float64Array(0);
  size = new Float64Array(0);
  children = new Uint32Array(0);
  leaf = new Uint8Array(0);
  head = new Uint32Array(0);
  value = new Float64Array(0);
  cx = new Float64Array(0);
  cy = new Float64Array(0);
  readonly next: Uint32Array;

  constructor(points: number) {
    this.next = new Uint32Array(points);
    this.grow(Math.max(64, points * 2));
  }

  private grow(capacity: number): void {
    const more = <T extends Float64Array | Uint32Array | Uint8Array>(old: T, fresh: T): T => {
      fresh.set(old);
      return fresh;
    };
    this.x0 = more(this.x0, new Float64Array(capacity));
    this.y0 = more(this.y0, new Float64Array(capacity));
    this.size = more(this.size, new Float64Array(capacity));
    this.children = more(this.children, new Uint32Array(capacity * 4));
    this.leaf = more(this.leaf, new Uint8Array(capacity));
    this.head = more(this.head, new Uint32Array(capacity));
    this.value = more(this.value, new Float64Array(capacity));
    this.cx = more(this.cx, new Float64Array(capacity));
    this.cy = more(this.cy, new Float64Array(capacity));
    this.capacity = capacity;
  }

  private cell(x0: number, y0: number, size: number): number {
    if (this.count === this.capacity) this.grow(this.capacity * 2);
    const at = this.count++;
    this.x0[at] = x0;
    this.y0[at] = y0;
    this.size[at] = size;
    this.leaf[at] = 1;
    this.head[at] = NONE;
    this.value[at] = 0;
    this.children.fill(NONE, at * 4, at * 4 + 4);
    return at;
  }

  private slot(at: number, px: number, py: number): number {
    const half = this.size[at]! / 2;
    return (Number(py >= this.y0[at]! + half) << 1) | Number(px >= this.x0[at]! + half);
  }

  private child(at: number, slot: number): number {
    const half = this.size[at]! / 2;
    const made = this.cell(slot & 1 ? this.x0[at]! + half : this.x0[at]!, slot & 2 ? this.y0[at]! + half : this.y0[at]!, half);
    this.children[at * 4 + slot] = made;
    return made;
  }

  build(x: Float64Array, y: Float64Array): void {
    const n = x.length;
    this.count = 0;
    this.next.fill(NONE);
    if (n === 0) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i += 1) {
      const px = x[i]!;
      const py = y[i]!;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const x0 = Math.floor(minX);
    const y0 = Math.floor(minY);
    let size = 1;
    while (x0 + size <= maxX || y0 + size <= maxY) size *= 2;
    this.cell(x0, y0, size);
    for (let point = 0; point < n; point += 1) this.insert(point, x, y);
  }

  private insert(point: number, x: Float64Array, y: Float64Array): void {
    const px = x[point]!;
    const py = y[point]!;
    let at = 0;
    let depth = 0;
    for (;;) {
      if (this.leaf[at]) {
        const other = this.head[at]!;
        if (other === NONE) {
          this.head[at] = point;
          return;
        }
        if ((x[other] === px && y[other] === py) || depth >= MAX_DEPTH) {
          this.next[point] = other;
          this.head[at] = point;
          return;
        }
        // Split: the leaf's points go one level down, then this point carries on from here.
        this.leaf[at] = 0;
        this.head[at] = NONE;
        this.head[this.child(at, this.slot(at, x[other]!, y[other]!))] = other;
        continue;
      }
      const slot = this.slot(at, px, py);
      const below = this.children[at * 4 + slot]!;
      if (below === NONE) {
        this.head[this.child(at, slot)] = point;
        return;
      }
      at = below;
      depth += 1;
    }
  }

  /** d3-force's accumulate; children always come after their parent, so a backwards pass is post-order. */
  accumulate(strength: number, x: Float64Array, y: Float64Array): void {
    for (let at = this.count - 1; at >= 0; at -= 1) {
      if (this.leaf[at]) {
        const first = this.head[at]!;
        let value = 0;
        for (let point = first; point !== NONE; point = this.next[point]!) value += strength;
        this.value[at] = value;
        if (first !== NONE) {
          this.cx[at] = x[first]!;
          this.cy[at] = y[first]!;
        }
        continue;
      }
      let value = 0;
      let weight = 0;
      let sx = 0;
      let sy = 0;
      for (let k = 0; k < 4; k += 1) {
        const below = this.children[at * 4 + k]!;
        if (below === NONE) continue;
        const magnitude = Math.abs(this.value[below]!);
        if (magnitude) {
          value += this.value[below]!;
          weight += magnitude;
          sx += magnitude * this.cx[below]!;
          sy += magnitude * this.cy[below]!;
        }
      }
      this.value[at] = value;
      this.cx[at] = sx / weight;
      this.cy[at] = sy / weight;
    }
  }
}

/**
 * The layout the worker runs. #fmfqarnm: d3-force-3d's simulation, ported to
 * flat typed arrays (no node objects, no linked quadtree): on the 10k vault it
 * settles 3–4× faster with the same picture (#kfi4da3e). Same forces, same
 * order, same arithmetic as d3: the link spring with d3's degree bias (read at
 * the predicted position), the Barnes–Hut charge (theta, distanceMin 1,
 * distanceMax), the x/y centring, Weightless's boundary and drift, then
 * velocity decay; pinned nodes stay at their fixed point. Nodes without a
 * position start where d3 would put them (its phyllotaxis), and coincident
 * points are jiggled from d3's own random sequence.
 */
export function createLayout(input: LayoutInput): Layout {
  const count = input.x.length;
  const x = new Float64Array(count);
  const y = new Float64Array(count);
  const vx = new Float64Array(count);
  const vy = new Float64Array(count);
  const held = new Uint8Array(count);
  const heldX = new Float64Array(count);
  const heldY = new Float64Array(count);
  for (let i = 0; i < count; i += 1) {
    const known = Number.isFinite(input.x[i]) && Number.isFinite(input.y[i]);
    x[i] = known ? input.x[i]! : Number.NaN;
    y[i] = known ? input.y[i]! : Number.NaN;
    if (known && input.fixed && input.fixed.length === count && input.fixed[i]) {
      held[i] = 1;
      heldX[i] = x[i]!;
      heldY[i] = y[i]!;
    }
  }
  if (input.pinned >= 0 && input.pinned < count) {
    held[input.pinned] = 1;
    heldX[input.pinned] = 0;
    heldY[input.pinned] = 0;
  }
  // d3's initializeNodes: a held node starts at its fixed point; one without a position gets the phyllotaxis spot for its index.
  const angle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i += 1) {
    if (held[i]) {
      x[i] = heldX[i]!;
      y[i] = heldY[i]!;
    }
    if (Number.isNaN(x[i]) || Number.isNaN(y[i])) {
      const radius = 10 * Math.sqrt(0.5 + i);
      x[i] = radius * Math.cos(i * angle);
      y[i] = radius * Math.sin(i * angle);
    }
  }

  const pairs: number[] = [];
  for (let i = 0; i + 1 < input.links.length; i += 2) {
    const source = input.links[i]!;
    const target = input.links[i + 1]!;
    if (source < count && target < count && source !== target) pairs.push(source, target);
  }
  const linkCount = pairs.length / 2;
  const sources = new Uint32Array(linkCount);
  const targets = new Uint32Array(linkCount);
  const degree = new Uint32Array(count);
  for (let i = 0; i < linkCount; i += 1) {
    const source = pairs[2 * i]!;
    const target = pairs[2 * i + 1]!;
    sources[i] = source;
    targets[i] = target;
    degree[source] = degree[source]! + 1;
    degree[target] = degree[target]! + 1;
  }
  const bias = new Float64Array(linkCount);
  for (let i = 0; i < linkCount; i += 1) bias[i] = degree[sources[i]!]! / (degree[sources[i]!]! + degree[targets[i]!]!);

  const s = LAYOUT_SETTINGS;
  const alphaDecay = input.reducedMotion ? s.alphaDecayReduced : s.alphaDecay;
  const keep = 1 - s.velocityDecay;
  const maxTicks = input.reducedMotion ? s.maxTicksReduced : s.maxTicks;
  const theta2 = chargeTheta(count) ** 2;
  const reach2 = input.chargeDistanceMax ** 2;
  const charge = input.chargeStrength;
  const random = lcg();
  const jiggle = () => (random() - 0.5) * 1e-6;
  const tree = new QuadTree(count);
  const stack = new Uint32Array(4 * MAX_DEPTH + 8);
  // #5gui4ery: the drift's slowly turning heading per node, set on its first tick.
  const headingX = input.driftStrength > 0 ? new Float64Array(count) : null;
  const headingY = input.driftStrength > 0 ? new Float64Array(count) : null;
  const headed = input.driftStrength > 0 ? new Uint8Array(count) : null;

  const link = (alpha: number) => {
    const distance = input.linkDistance;
    const strength = input.linkStrength;
    for (let i = 0; i < linkCount; i += 1) {
      const source = sources[i]!;
      const target = targets[i]!;
      let dx = x[target]! + vx[target]! - x[source]! - vx[source]! || jiggle();
      let dy = y[target]! + vy[target]! - y[source]! - vy[source]! || jiggle();
      let l = Math.sqrt(dx * dx + dy * dy);
      l = ((l - distance) / l) * alpha * strength;
      dx *= l;
      dy *= l;
      let b = bias[i]!;
      vx[target] = vx[target]! - (dx * b);
      vy[target] = vy[target]! - (dy * b);
      b = 1 - b;
      vx[source] = vx[source]! + dx * b;
      vy[source] = vy[source]! + dy * b;
    }
  };

  const manyBody = (alpha: number) => {
    tree.build(x, y);
    tree.accumulate(charge, x, y);
    const { size, value, cx, cy, leaf, head, children, next } = tree;
    for (let node = 0; node < count; node += 1) {
      const nx = x[node]!;
      const ny = y[node]!;
      let top = 0;
      stack[top++] = 0;
      while (top > 0) {
        const at = stack[--top]!;
        const quadValue = value[at]!;
        if (!quadValue) continue;
        let dx = cx[at]! - nx;
        let dy = cy[at]! - ny;
        const w = size[at]!;
        let l = dx * dx + dy * dy;
        // Barnes–Hut: far enough away, the whole cell counts as one charge.
        if ((w * w) / theta2 < l) {
          if (l < reach2) {
            if (dx === 0) (dx = jiggle()), (l += dx * dx);
            if (dy === 0) (dy = jiggle()), (l += dy * dy);
            if (l < 1) l = Math.sqrt(l);
            vx[node] = vx[node]! + (dx * quadValue * alpha) / l;
            vy[node] = vy[node]! + (dy * quadValue * alpha) / l;
          }
          continue;
        }
        if (!leaf[at]) {
          // d3 visits the children in order 0–3: pushed in reverse, they pop in that order.
          for (let k = 3; k >= 0; k -= 1) {
            const below = children[at * 4 + k]!;
            if (below !== NONE) stack[top++] = below;
          }
          continue;
        }
        if (l >= reach2) continue;
        const first = head[at]!;
        if (first !== node || next[first] !== NONE) {
          if (dx === 0) (dx = jiggle()), (l += dx * dx);
          if (dy === 0) (dy = jiggle()), (l += dy * dy);
          if (l < 1) l = Math.sqrt(l);
        }
        for (let point = first; point !== NONE; point = next[point]!) {
          if (point === node) continue;
          const pull = (charge * alpha) / l;
          vx[node] = vx[node]! + dx * pull;
          vy[node] = vy[node]! + dy * pull;
        }
      }
    }
  };

  const boundary = () => {
    // As boundaryForce: nothing inside 65 % of the radius, then a smooth ramp; not scaled by alpha.
    const limit = input.boundaryRadius;
    const inner = limit * 0.65;
    for (let i = 0; i < count; i += 1) {
      if (held[i]) continue;
      const dx = x[i]!;
      const dy = y[i]!;
      const distance = Math.hypot(dx, dy);
      if (distance <= inner) continue;
      const t = Math.min(1, (distance - inner) / (limit - inner));
      const ramp = t * t * (3 - 2 * t);
      const pull = input.boundaryStrength * ramp * Math.max(1, distance / limit);
      vx[i] = vx[i]! - (dx * (pull / distance));
      vy[i] = vy[i]! - (dy * (pull / distance));
    }
  };

  const drift = () => {
    // As driftForce: a small persistent velocity per free node that slowly turns.
    const strength = input.driftStrength;
    for (let i = 0; i < count; i += 1) {
      if (held[i]) continue;
      if (!headed![i]) {
        const turn = Math.random() * Math.PI * 2;
        headingX![i] = Math.cos(turn) * strength;
        headingY![i] = Math.sin(turn) * strength;
        headed![i] = 1;
      } else {
        const turn = (Math.random() - 0.5) * 0.12;
        const cos = Math.cos(turn);
        const sin = Math.sin(turn);
        const hx = headingX![i]! * cos - headingY![i]! * sin;
        headingY![i] = headingX![i]! * sin + headingY![i]! * cos;
        headingX![i] = hx;
      }
      vx[i] = vx[i]! + headingX![i]!;
      vy[i] = vy[i]! + headingY![i]!;
    }
  };

  let alpha = 1;
  let ticks = 0;
  const settled = () => ticks >= maxTicks || alpha < s.alphaMin;
  return {
    tick(): boolean {
      if (settled()) return true;
      alpha += (0 - alpha) * alphaDecay;
      link(alpha);
      manyBody(alpha);
      if (input.centerStrengthX !== 0) for (let i = 0; i < count; i += 1) vx[i] = vx[i]! + (0 - x[i]!) * input.centerStrengthX * alpha;
      if (input.centerStrengthY !== 0) for (let i = 0; i < count; i += 1) vy[i] = vy[i]! + (0 - y[i]!) * input.centerStrengthY * alpha;
      if (input.boundaryRadius > 0) boundary();
      if (input.driftStrength > 0) drift();
      for (let i = 0; i < count; i += 1) {
        if (held[i]) {
          x[i] = heldX[i]!;
          vx[i] = 0;
          y[i] = heldY[i]!;
          vy[i] = 0;
        } else {
          vx[i] = vx[i]! * keep;
          x[i] = x[i]! + vx[i]!;
          vy[i] = vy[i]! * keep;
          y[i] = y[i]! + vy[i]!;
        }
      }
      ticks += 1;
      return settled();
    },
    get ticks() {
      return ticks;
    },
    progress() {
      if (settled()) return 1;
      // Alpha decays geometrically to alphaMin; the tick cap may come first.
      const byAlpha = Math.log(Math.max(alpha, s.alphaMin)) / Math.log(s.alphaMin);
      return Math.min(1, Math.max(ticks / maxTicks, byAlpha));
    },
    positions(outX = new Float32Array(count), outY = new Float32Array(count)) {
      outX.set(x);
      outY.set(y);
      return { x: outX, y: outY };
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
