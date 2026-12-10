import { describe, expect, it } from "vitest";
import { createDragSimulation, dragGroup, linksOutsideGroup } from "../src/graph/drag-group";
import { buildLinkIndex } from "../src/graph/link-layer";

/**
 * #9ig2rdw5: a drag on a big graph moves a small group (the page and up to two links away) through its own
 * simulation; the links outside it stay in the cached picture. Synthetic graph: a chain 0-1-2-3-4 plus a hub 5
 * linked to 0 and to 6..9.
 */
type N = { id: string; x?: number; y?: number; fx?: number | null; fy?: number | null };
function graph() {
  const nodes: N[] = Array.from({ length: 10 }, (_, i) => ({ id: `P${i}`, x: i * 40, y: 0 }));
  const pairs: Array<[number, number]> = [[0, 1], [1, 2], [2, 3], [3, 4], [5, 0], [5, 6], [5, 7], [5, 8], [5, 9]];
  const index = buildLinkIndex(nodes, pairs.map(([s, t]) => ({ source: `P${s}`, target: `P${t}` })), () => false);
  return { nodes, index };
}

describe("a big graph's drag group (#9ig2rdw5)", () => {
  it("is the page and the pages up to two links away, capped", () => {
    const { index } = graph();
    expect(new Set(dragGroup(index, 2))).toEqual(new Set([2, 1, 3, 0, 4]));
    expect(new Set(dragGroup(index, 0))).toEqual(new Set([0, 1, 5, 2, 6, 7, 8, 9]));
    expect(new Set(dragGroup(index, 2, 1))).toEqual(new Set([2, 1, 3]));
    expect(dragGroup(index, 5, 2, 3)).toHaveLength(3);
  });

  it("leaves in the picture only the links with neither end in the group", () => {
    const { index } = graph();
    const outside = linksOutsideGroup(index, [2, 1, 3]);
    // [0,1] [1,2] [2,3] [3,4] touch the group; the hub's five links don't.
    expect([...outside]).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1]);
  });

  it("the group follows the dragged page; pages outside it and pinned pages don't move; it settles after release", () => {
    const { nodes, index } = graph();
    const group = dragGroup(index, 2, 1); // 2, 1, 3; anchors 0 and 4
    nodes[3]!.fx = nodes[3]!.x; // pinned in the group
    nodes[3]!.fy = nodes[3]!.y;
    const before = nodes.map((node) => ({ x: node.x!, y: node.y! }));
    const sim = createDragSimulation(index, group, { linkDistance: 40, linkStrength: 0.5, chargeStrength: -60, chargeDistanceMax: 400 });
    // Drag page 2 far down.
    nodes[2]!.fx = nodes[2]!.x = 80;
    nodes[2]!.fy = nodes[2]!.y = 400;
    for (let i = 0; i < 60; i += 1) sim.tick();
    expect(nodes[1]!.y!).toBeGreaterThan(50); // pulled after it
    for (const i of [0, 4, 5, 6]) expect([nodes[i]!.x, nodes[i]!.y]).toEqual([before[i]!.x, before[i]!.y]);
    expect([nodes[3]!.x, nodes[3]!.y]).toEqual([before[3]!.x, before[3]!.y]);
    sim.release();
    let settled = false;
    for (let i = 0; i < 500 && !settled; i += 1) settled = sim.tick();
    expect(settled).toBe(true);
    expect(nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true);
  });

  it("only reports settled after release, so GraphCanvas must call release() (#55nncqiu Must)", () => {
    const { index } = graph();
    const sim = createDragSimulation(index, dragGroup(index, 2, 1), { linkDistance: 40, linkStrength: 0.5, chargeStrength: -60, chargeDistanceMax: 400 });
    // While the pointer is down the simulation runs indefinitely: 5,000 ticks never settle.
    let settled = false;
    for (let i = 0; i < 5_000 && !settled; i += 1) settled = sim.tick();
    expect(settled).toBe(false);
    // After release it settles (alpha decays or the tick cap), so the frame loop can stop.
    sim.release();
    for (let i = 0; i < 500 && !settled; i += 1) settled = sim.tick();
    expect(settled).toBe(true);
  });
});