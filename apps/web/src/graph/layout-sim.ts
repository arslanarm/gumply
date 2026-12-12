/**
 * The layout the worker runs. #fmfqarnm: d3-force-3d's simulation, ported to
 * flat typed arrays (no node objects, no linked quadtree): on the 10k vault it
 * settles about 4× faster with the same picture (#kfi4da3e). Same forces, same
 * order, same arithmetic as d3: the link spring with d3's degree bias (read at
 * the predicted position), the Barnes–Hut charge (theta, distanceMin 1,
 * distanceMax), the x/y centring, Weightless's boundary and drift, then
 * velocity decay; held nodes stay at their fixed point. Nodes without a
 * position start where d3 would put them (its phyllotaxis), and coincident
 * points are jiggled from d3's own random sequence.
 */
import { chargeTheta, LAYOUT_SETTINGS, type Layout, type LayoutInput } from "./layout-forces.js";
import { d3Random, MAX_DEPTH, NONE, QuadTree } from "./layout-quadtree.js";

/** Every node's position, velocity and pin, as flat arrays. */
interface Bodies {
  count: number;
  x: Float64Array;
  y: Float64Array;
  vx: Float64Array;
  vy: Float64Array;
  held: Uint8Array;
  heldX: Float64Array;
  heldY: Float64Array;
}

type Force = (alpha: number) => void;

/** d3's initializeNodes: a held node starts at its fixed point; one without a position gets the phyllotaxis spot for its index. */
function bodiesFor(input: LayoutInput): Bodies {
  const count = input.x.length;
  const bodies: Bodies = {
    count,
    x: new Float64Array(count),
    y: new Float64Array(count),
    vx: new Float64Array(count),
    vy: new Float64Array(count),
    held: new Uint8Array(count),
    heldX: new Float64Array(count),
    heldY: new Float64Array(count),
  };
  const { x, y, held, heldX, heldY } = bodies;
  const fixed = input.fixed && input.fixed.length === count ? input.fixed : null;
  for (let i = 0; i < count; i += 1) {
    const known = Number.isFinite(input.x[i]) && Number.isFinite(input.y[i]);
    x[i] = known ? input.x[i]! : Number.NaN;
    y[i] = known ? input.y[i]! : Number.NaN;
    if (known && fixed?.[i]) {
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
  return bodies;
}

/** d3's forceLink with one iteration: a spring per link, split by d3's degree bias. Self-links and out-of-range ends are left out. */
function linkForce(bodies: Bodies, links: Uint32Array, distance: number, strength: number, jiggle: () => number): Force {
  const { count, x, y, vx, vy } = bodies;
  const pairs: number[] = [];
  for (let i = 0; i + 1 < links.length; i += 2) {
    const source = links[i]!;
    const target = links[i + 1]!;
    if (source < count && target < count && source !== target) pairs.push(source, target);
  }
  const m = pairs.length / 2;
  const degree = new Uint32Array(count);
  for (const end of pairs) degree[end] = degree[end]! + 1;
  const bias = new Float64Array(m);
  for (let i = 0; i < m; i += 1) bias[i] = degree[pairs[2 * i]!]! / (degree[pairs[2 * i]!]! + degree[pairs[2 * i + 1]!]!);
  const sources = Uint32Array.from({ length: m }, (_, i) => pairs[2 * i]!);
  const targets = Uint32Array.from({ length: m }, (_, i) => pairs[2 * i + 1]!);
  return (alpha) => {
    for (let i = 0; i < m; i += 1) {
      const source = sources[i]!;
      const target = targets[i]!;
      let dx = x[target]! + vx[target]! - x[source]! - vx[source]! || jiggle();
      let dy = y[target]! + vy[target]! - y[source]! - vy[source]! || jiggle();
      let l = Math.sqrt(dx * dx + dy * dy);
      l = ((l - distance) / l) * alpha * strength;
      dx *= l;
      dy *= l;
      const b = bias[i]!;
      vx[target] = vx[target]! - dx * b;
      vy[target] = vy[target]! - dy * b;
      vx[source] = vx[source]! + dx * (1 - b);
      vy[source] = vy[source]! + dy * (1 - b);
    }
  };
}

/** d3's forceManyBody: Barnes–Hut over a quadtree rebuilt every tick (distanceMin 1). */
function manyBodyForce(bodies: Bodies, charge: number, theta: number, distanceMax: number, jiggle: () => number): Force {
  const { count, x, y, vx, vy } = bodies;
  const tree = new QuadTree(count);
  const stack = new Uint32Array(4 * MAX_DEPTH + 8);
  const theta2 = theta * theta;
  const reach2 = distanceMax * distanceMax;
  return (alpha) => {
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
        // Far enough away, the whole cell counts as one charge.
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
}

/** d3's forceX(0) and forceY(0); a zero strength is no force at all, as createLayout never adds one. */
function centreForce(bodies: Bodies, strengthX: number, strengthY: number): Force {
  const { count, x, y, vx, vy } = bodies;
  return (alpha) => {
    if (strengthX !== 0) for (let i = 0; i < count; i += 1) vx[i] = vx[i]! + (0 - x[i]!) * strengthX * alpha;
    if (strengthY !== 0) for (let i = 0; i < count; i += 1) vy[i] = vy[i]! + (0 - y[i]!) * strengthY * alpha;
  };
}

/** As boundaryForce (#5gui4ery): nothing inside 65 % of the radius, then a smooth ramp; not scaled by alpha. */
function boundaryPull(bodies: Bodies, limit: number, strength: number): Force {
  const { count, x, y, vx, vy, held } = bodies;
  const inner = limit * 0.65;
  return () => {
    for (let i = 0; i < count; i += 1) {
      if (held[i]) continue;
      const dx = x[i]!;
      const dy = y[i]!;
      const distance = Math.hypot(dx, dy);
      if (distance <= inner) continue;
      const t = Math.min(1, (distance - inner) / (limit - inner));
      const ramp = t * t * (3 - 2 * t);
      const pull = strength * ramp * Math.max(1, distance / limit);
      vx[i] = vx[i]! - dx * (pull / distance);
      vy[i] = vy[i]! - dy * (pull / distance);
    }
  };
}

/** As driftForce (#5gui4ery): a small persistent velocity per free node that slowly turns. */
function drift(bodies: Bodies, strength: number, random: () => number): Force {
  const { count, vx, vy, held } = bodies;
  const headingX = new Float64Array(count);
  const headingY = new Float64Array(count);
  const headed = new Uint8Array(count);
  return () => {
    for (let i = 0; i < count; i += 1) {
      if (held[i]) continue;
      if (!headed[i]) {
        const turn = random() * Math.PI * 2;
        headingX[i] = Math.cos(turn) * strength;
        headingY[i] = Math.sin(turn) * strength;
        headed[i] = 1;
      } else {
        const turn = (random() - 0.5) * 0.12;
        const cos = Math.cos(turn);
        const sin = Math.sin(turn);
        const hx = headingX[i]! * cos - headingY[i]! * sin;
        headingY[i] = headingX[i]! * sin + headingY[i]! * cos;
        headingX[i] = hx;
      }
      vx[i] = vx[i]! + headingX[i]!;
      vy[i] = vy[i]! + headingY[i]!;
    }
  };
}

/** d3's position step: velocity decay, then move; a held node is put back on its fixed point. */
function integrate(bodies: Bodies, keep: number): void {
  const { count, x, y, vx, vy, held, heldX, heldY } = bodies;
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
}

/**
 * A layout run. `random` drives Weightless's drift only (a port, §2 of
 * docs/engineering.md; the worker passes none). Coincident points use d3's
 * own fixed sequence, as d3 does.
 */
export function createLayout(input: LayoutInput, random: () => number = Math.random): Layout {
  const s = LAYOUT_SETTINGS;
  const bodies = bodiesFor(input);
  const { count, x, y } = bodies;
  const d3 = d3Random();
  const jiggle = () => (d3() - 0.5) * 1e-6;
  // The order d3 runs them in: as createLayout added them to the simulation.
  const forces: Force[] = [
    linkForce(bodies, input.links, input.linkDistance, input.linkStrength, jiggle),
    manyBodyForce(bodies, input.chargeStrength, chargeTheta(count), input.chargeDistanceMax, jiggle),
    centreForce(bodies, input.centerStrengthX, input.centerStrengthY),
  ];
  if (input.boundaryRadius > 0) forces.push(boundaryPull(bodies, input.boundaryRadius, input.boundaryStrength));
  if (input.driftStrength > 0) forces.push(drift(bodies, input.driftStrength, random));
  const alphaDecay = input.reducedMotion ? s.alphaDecayReduced : s.alphaDecay;
  const maxTicks = input.reducedMotion ? s.maxTicksReduced : s.maxTicks;
  let alpha = 1;
  let ticks = 0;
  const settled = () => ticks >= maxTicks || alpha < s.alphaMin;
  return {
    tick(): boolean {
      if (settled()) return true;
      alpha += (0 - alpha) * alphaDecay;
      for (const force of forces) force(alpha);
      integrate(bodies, 1 - s.velocityDecay);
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
