import { forceLink, forceManyBody, forceSimulation, forceX, forceY } from "d3-force-3d";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundaryForce, chargeTheta, driftForce, LAYOUT_SETTINGS, layoutInputFor, type LayoutInput } from "../src/graph/layout-forces";
import { NONE, QuadTree } from "../src/graph/layout-quadtree";
import { LAYOUTS, type CreateLayout } from "./layout-impls";

/**
 * #fmfqarnm: the worker's layout runs over flat typed arrays instead of
 * d3-force-3d's node objects. It must be the same layout: the same forces,
 * order and arithmetic. So it is checked against d3 itself (the previous
 * createLayout, kept here as the reference) on the same input: the positions
 * match, and so do the picture's numbers (link length, spread, crowding).
 */

interface SimNode {
  index?: number;
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  fx?: number | null;
  fy?: number | null;
}

/** The previous createLayout (d3-force-3d), run to the end: the reference. */
function d3Layout(input: LayoutInput): { x: Float64Array; y: Float64Array; ticks: number } {
  const count = input.x.length;
  const nodes: SimNode[] = [];
  for (let i = 0; i < count; i += 1) {
    const node: SimNode = { index: i };
    if (Number.isFinite(input.x[i]) && Number.isFinite(input.y[i])) {
      node.x = input.x[i];
      node.y = input.y[i];
    }
    nodes.push(node);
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
    .force("link", forceLink(links).id((node: SimNode) => node.index).distance(input.linkDistance).strength(input.linkStrength))
    .force("charge", forceManyBody().strength(input.chargeStrength).distanceMax(input.chargeDistanceMax).theta(chargeTheta(count)));
  if (input.centerStrengthX !== 0) simulation.force("x", forceX(0).strength(input.centerStrengthX));
  if (input.centerStrengthY !== 0) simulation.force("y", forceY(0).strength(input.centerStrengthY));
  if (input.boundaryRadius > 0) simulation.force("boundary", boundaryForce(input.boundaryRadius, input.boundaryStrength));
  if (input.driftStrength > 0) simulation.force("drift", driftForce(input.driftStrength));
  const maxTicks = input.reducedMotion ? s.maxTicksReduced : s.maxTicks;
  let ticks = 0;
  while (ticks < maxTicks && simulation.alpha() >= s.alphaMin) {
    simulation.tick();
    ticks += 1;
  }
  return { x: Float64Array.from(nodes, (node) => node.x!), y: Float64Array.from(nodes, (node) => node.y!), ticks };
}

function typedLayout(createLayout: CreateLayout, input: LayoutInput, random?: () => number): { x: Float32Array; y: Float32Array; ticks: number } {
  const layout = createLayout(input, random);
  while (!layout.tick()) {
    // run to the end
  }
  return { ...layout.positions(), ticks: layout.ticks };
}

/** A seeded random (mulberry32), so the generated graphs repeat. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A vault-like graph: clusters of 25 pages linking inside their cluster, a few hubs, some orphans, duplicate links. */
function vaultGraph(count: number, seed = 1) {
  const random = seeded(seed);
  const nodes = Array.from({ length: count }, (_, i) => ({ id: `Page ${i}` }) as { id: string; x?: number; y?: number; fx?: number; fy?: number });
  const links: Array<{ source: string; target: string }> = [];
  for (let i = 0; i < count; i += 1) {
    if (i % 17 === 5) continue; // orphans
    const base = Math.floor(i / 25) * 25;
    for (let k = 0; k < 3; k += 1) links.push({ source: `Page ${i}`, target: `Page ${Math.min(count - 1, base + Math.floor(random() * 25))}` });
    if (random() < 0.3) links.push({ source: `Page ${i}`, target: `Page ${Math.floor(random() * 10)}` }); // hubs
    if (random() < 0.1) links.push({ source: `Page ${i}`, target: `Page ${Math.floor(random() * count)}` });
  }
  return { nodes, links };
}

const options = { centerId: null, width: 1200, height: 800, reducedMotion: false } as const;

/** The numbers the #kfi4da3e comparison used: link lengths, spread and overlapping dots. */
function picture(x: ArrayLike<number>, y: ArrayLike<number>, links: Uint32Array) {
  const lengths: number[] = [];
  for (let i = 0; i + 1 < links.length; i += 2) lengths.push(Math.hypot(x[links[i]!]! - x[links[i + 1]!]!, y[links[i]!]! - y[links[i + 1]!]!));
  lengths.sort((a, b) => a - b);
  let mx = 0;
  let my = 0;
  for (let i = 0; i < x.length; i += 1) (mx += x[i]!), (my += y[i]!);
  mx /= x.length;
  my /= x.length;
  const radii = Array.from({ length: x.length }, (_, i) => Math.hypot(x[i]! - mx, y[i]! - my)).sort((a, b) => a - b);
  let crowded = 0;
  for (let i = 0; i < x.length; i += 1) {
    for (let j = 0; j < x.length; j += 1) {
      if (i !== j && Math.abs(x[i]! - x[j]!) < 5 && Math.hypot(x[i]! - x[j]!, y[i]! - y[j]!) < 5) {
        crowded += 1;
        break;
      }
    }
  }
  return { medianLink: lengths[Math.floor(lengths.length / 2)]!, p95Radius: radii[Math.floor(radii.length * 0.95)]!, crowded };
}

/** The largest gap between two layouts' positions. */
function largestGap(a: { x: ArrayLike<number>; y: ArrayLike<number> }, b: { x: ArrayLike<number>; y: ArrayLike<number> }): number {
  let gap = 0;
  for (let i = 0; i < a.x.length; i += 1) gap = Math.max(gap, Math.abs(a.x[i]! - b.x[i]!), Math.abs(a.y[i]! - b.y[i]!));
  return gap;
}

afterEach(() => vi.restoreAllMocks());

describe.each(LAYOUTS)("the %s layout is d3's layout (#fmfqarnm, #tjyfch6t)", (_, createLayout) => {
  it("a big graph (θ 1.2): the same positions as d3-force-3d, and the same picture", () => {
    const { nodes, links } = vaultGraph(5200);
    expect(chargeTheta(nodes.length)).toBe(1.2);
    const input = layoutInputFor(nodes, links, options);
    const reference = d3Layout(input);
    const typed = typedLayout(createLayout, input);
    expect(typed.ticks).toBe(reference.ticks);
    // Float32 output: the same layout to well under a pixel.
    expect(largestGap(typed, reference)).toBeLessThan(0.01);
    const want = picture(reference.x, reference.y, input.links);
    const got = picture(typed.x, typed.y, input.links);
    expect(Math.abs(got.medianLink - want.medianLink) / want.medianLink).toBeLessThan(0.01);
    expect(Math.abs(got.p95Radius - want.p95Radius) / want.p95Radius).toBeLessThan(0.01);
    expect(Math.abs(got.crowded - want.crowded)).toBeLessThanOrEqual(Math.max(5, want.crowded * 0.02));
  }, 60_000);

  it("a smaller graph (θ 0.9), reduced motion, and positions carried over from a previous run", () => {
    const { nodes, links } = vaultGraph(800, 7);
    const random = seeded(3);
    nodes.forEach((node, i) => {
      if (i % 3 === 0) (node.x = random() * 600 - 300), (node.y = random() * 600 - 300);
    });
    for (const reducedMotion of [false, true]) {
      const input = layoutInputFor(nodes, links, { ...options, reducedMotion });
      const reference = d3Layout(input);
      const typed = typedLayout(createLayout, input);
      expect(typed.ticks).toBe(reference.ticks);
      expect(largestGap(typed, reference)).toBeLessThan(0.01);
    }
  }, 30_000);

  it("the local graph's page and pages the user pinned stay put, as in d3", () => {
    const { nodes, links } = vaultGraph(400, 11);
    nodes[10]!.x = nodes[10]!.fx = 120;
    nodes[10]!.y = nodes[10]!.fy = -80;
    for (const centerId of [null, "Page 3"]) {
      const input = layoutInputFor(nodes, links, { ...options, centerId });
      const reference = d3Layout(input);
      const typed = typedLayout(createLayout, input);
      expect(largestGap(typed, reference)).toBeLessThan(0.01);
      if (centerId) expect([typed.x[3], typed.y[3]]).toEqual([0, 0]);
      else expect([typed.x[10], typed.y[10]]).toEqual([120, -80]);
    }
  });

  it("Weightless: the boundary and the drift move the nodes exactly as d3 with those forces does", () => {
    const { nodes, links } = vaultGraph(300, 5);
    const input = layoutInputFor(nodes, links, { ...options, weightless: true, boundaryRadius: 500 });
    expect(input.boundaryRadius).toBe(500);
    expect(input.driftStrength).toBeGreaterThan(0);
    // The drift's headings are random: both runs get the same sequence (d3's driftForce reads Math.random).
    const random = seeded(9);
    vi.spyOn(Math, "random").mockImplementation(() => random());
    const reference = d3Layout(input);
    vi.restoreAllMocks();
    const typed = typedLayout(createLayout, input, seeded(9));
    expect(largestGap(typed, reference)).toBeLessThan(0.01);
  });

  it("coincident points, self-links, links out of range and an empty graph", () => {
    const x = Float32Array.from([5, 5, 5, Number.NaN, 0]);
    const y = Float32Array.from([5, 5, 5, Number.NaN, 0]);
    const base = layoutInputFor([], [], options);
    const input: LayoutInput = { ...base, ...layoutInputFor(Array.from({ length: 5 }, (_, i) => ({ id: `${i}` })), [], options), x, y, links: Uint32Array.from([0, 1, 1, 1, 2, 9, 3, 4]) };
    const reference = d3Layout(input);
    const typed = typedLayout(createLayout, input);
    expect(largestGap(typed, reference)).toBeLessThan(0.01);
    expect(new Set(Array.from(typed.x, (value, i) => `${value},${typed.y[i]}`)).size).toBe(5);
    const empty = createLayout({ ...base, x: new Float32Array(0), y: new Float32Array(0), links: new Uint32Array(0) });
    expect(empty.tick()).toBe(false);
    expect(empty.positions().x.length).toBe(0);
  });

  it("the quadtree's root square is d3's: from the floored minimum, doubled until it holds every point", () => {
    const tree = new QuadTree(3);
    tree.build(Float64Array.from([-0.5, 300, 10]), Float64Array.from([2.5, 150, 10]));
    // d3-quadtree's cover: x0 = floor(-0.5) = -1, y0 = floor(2.5) = 2, side 1 doubled until 300 fits: 512.
    expect([tree.x0[0], tree.y0[0], tree.size[0]]).toEqual([-1, 2, 512]);
    // Three separate points: each ends up alone in a leaf.
    const leaves = Array.from({ length: tree.count }, (_, at) => at).filter((at) => tree.leaf[at] && tree.head[at] !== NONE);
    expect(leaves).toHaveLength(3);
  });
});
