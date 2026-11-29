/**
 * #9ig2rdw5: dragging a page on a big graph (laid out by the worker). Repainting every link on each move took
 * ~80% of a 10k graph's drag frame (a profile: the link picture's raster and copy, not the forces). So a drag moves
 * only a small group, the dragged page and the pages up to two links away, through a simulation of its own; the
 * links between pages outside the group stay in the cached picture, and only the group's links are drawn live.
 */
import { forceLink, forceManyBody, forceSimulation } from "d3-force-3d";
import type { LinkIndex } from "./link-layer.js";

/** At most this many pages move with a drag (a hub's two hops can be most of the graph). */
export const DRAG_GROUP_MAX = 300;

/**
 * The pages a drag moves: `start`, then its neighbours, then theirs (breadth first, up to `hops` links away and at
 * most `max` pages). Returns node indices into `index.nodes`.
 */
export function dragGroup(index: LinkIndex, start: number, hops = 2, max = DRAG_GROUP_MAX): number[] {
  const count = index.nodes.length;
  // Neighbours by node, as offsets into one array (CSR).
  const degree = new Uint32Array(count + 1);
  for (let i = 0; i < index.count; i += 1) {
    degree[index.source[i]! + 1]! += 1;
    degree[index.target[i]! + 1]! += 1;
  }
  for (let i = 0; i < count; i += 1) degree[i + 1]! += degree[i]!;
  const fill = degree.slice(0, count);
  const next = new Uint32Array(index.count * 2);
  for (let i = 0; i < index.count; i += 1) {
    const s = index.source[i]!;
    const t = index.target[i]!;
    next[fill[s]!++] = t;
    next[fill[t]!++] = s;
  }
  const seen = new Uint8Array(count);
  const group = [start];
  seen[start] = 1;
  let frontier = [start];
  for (let hop = 0; hop < hops && group.length < max; hop += 1) {
    const reached: number[] = [];
    for (const node of frontier) {
      for (let k = degree[node]!; k < degree[node + 1]!; k += 1) {
        const other = next[k]!;
        if (seen[other]) continue;
        seen[other] = 1;
        group.push(other);
        reached.push(other);
        if (group.length >= max) return group;
      }
    }
    frontier = reached;
  }
  return group;
}

/** 1 for each link with neither end in the group: those stay in the cached picture while the group moves. */
export function linksOutsideGroup(index: LinkIndex, group: readonly number[]): Uint8Array {
  const inGroup = new Uint8Array(index.nodes.length);
  for (const node of group) inGroup[node] = 1;
  const outside = new Uint8Array(index.count);
  for (let i = 0; i < index.count; i += 1) outside[i] = inGroup[index.source[i]!] || inGroup[index.target[i]!] ? 0 : 1;
  return outside;
}

/**
 * Repulsion among the group only: the anchors outside it (often thousands, around a hub) are fixed, so pushing them
 * is wasted, and a quadtree over them was most of a drag frame (a profile: ~26%). The group is the sim's first
 * `movable` nodes.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function groupOnly(force: any, movable: number): any {
  const wrapped = (alpha: number) => force(alpha);
  wrapped.initialize = (nodes: unknown[], ...rest: unknown[]) => force.initialize(nodes.slice(0, movable), ...rest);
  return wrapped;
}

interface Placed {
  x?: number;
  y?: number;
  fx?: number | null;
  fy?: number | null;
}

interface SimNode {
  index: number;
  x: number;
  y: number;
  fx?: number;
  fy?: number;
}

export interface DragSimulation {
  /** One step; the group's pages get their new positions. Returns whether it has settled (after release). */
  tick(): boolean;
  /** The pointer let go: the group settles, then stops. */
  release(): void;
}

/**
 * The group's own simulation: springs on every link that touches the group, repulsion within it. Pages outside the
 * group that it links to are fixed anchors; the dragged page and pinned pages are fixed where they are.
 */
export function createDragSimulation(
  index: LinkIndex,
  group: readonly number[],
  strengths: { linkDistance: number; linkStrength: number; chargeStrength: number; chargeDistanceMax: number },
): DragSimulation {
  const nodes = index.nodes as readonly Placed[];
  const local = new Map<number, number>();
  const sim: SimNode[] = [];
  const add = (node: number): number => {
    const known = local.get(node);
    if (known !== undefined) return known;
    const at = sim.length;
    local.set(node, at);
    const placed = nodes[node]!;
    sim.push({ index: at, x: placed.x ?? 0, y: placed.y ?? 0 });
    return at;
  };
  for (const node of group) add(node);
  const movable = group.length;
  const links: Array<{ source: number; target: number }> = [];
  for (let i = 0; i < index.count; i += 1) {
    const s = index.source[i]!;
    const t = index.target[i]!;
    if (!local.has(s) && !local.has(t)) continue;
    if (local.has(s) && local.get(s)! >= movable && local.has(t) && local.get(t)! >= movable) continue;
    links.push({ source: add(s), target: add(t) });
  }
  // Which real node each sim node is (for the anchors, read once).
  const realOf = new Int32Array(sim.length);
  for (const [node, at] of local) realOf[at] = node;
  // Anchors (outside the group) are fixed; inside it, whatever is fixed now (the dragged page, pins) too.
  const hold = (): void => {
    for (let i = 0; i < sim.length; i += 1) {
      const node = sim[i]!;
      const placed = nodes[realOf[i]!]!;
      if (i >= movable || (placed.fx != null && placed.fy != null)) {
        node.fx = placed.fx ?? placed.x ?? node.x;
        node.fy = placed.fy ?? placed.y ?? node.y;
      } else {
        node.fx = undefined;
        node.fy = undefined;
      }
    }
  };
  hold();
  const simulation = forceSimulation(sim, 2)
    .stop()
    .alpha(0.3)
    .alphaTarget(0.25)
    .alphaDecay(0.05)
    .velocityDecay(0.38)
    .force("link", forceLink(links).id((node: SimNode) => node.index).distance(strengths.linkDistance).strength(strengths.linkStrength))
    .force("charge", groupOnly(forceManyBody().strength(strengths.chargeStrength).distanceMax(strengths.chargeDistanceMax), movable));
  let released = false;
  let ticks = 0;
  return {
    tick(): boolean {
      hold();
      simulation.tick();
      ticks += 1;
      for (let i = 0; i < movable; i += 1) {
        const placed = nodes[realOf[i]!]!;
        if (placed.fx != null && placed.fy != null) continue;
        placed.x = sim[i]!.x;
        placed.y = sim[i]!.y;
      }
      return released && (simulation.alpha() < 0.02 || ticks > 400);
    },
    release(): void {
      released = true;
      ticks = 0;
      simulation.alphaTarget(0);
    },
  };
}
