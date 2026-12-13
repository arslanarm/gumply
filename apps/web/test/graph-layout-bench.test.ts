import { it } from "vitest";
import { layoutInputFor } from "../src/graph/layout-forces";
import { LAYOUTS } from "./layout-impls";
function seeded(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function vaultGraph(count: number, seed = 1) {
  const random = seeded(seed);
  const nodes = Array.from({ length: count }, (_, i) => ({ id: `Page ${i}` }));
  const links: Array<{ source: string; target: string }> = [];
  for (let i = 0; i < count; i += 1) {
    if (i % 17 === 5) continue;
    const base = Math.floor(i / 25) * 25;
    for (let k = 0; k < 3; k += 1) links.push({ source: `Page ${i}`, target: `Page ${Math.min(count - 1, base + Math.floor(random() * 25))}` });
    if (random() < 0.3) links.push({ source: `Page ${i}`, target: `Page ${Math.floor(random() * 10)}` });
    if (random() < 0.1) links.push({ source: `Page ${i}`, target: `Page ${Math.floor(random() * count)}` });
  }
  return { nodes, links };
}
/**
 * #tjyfch6t, plan/rust-tauri §9: the layout's time at 1k and 10k pages, TS typed arrays vs Rust/WASM,
 * interleaved, after one warm-up round. Opt-in (it takes about a minute):
 *   GUMPLY_LAYOUT_BENCH=1 npx vitest run apps/web/test/graph-layout-bench.test.ts
 */
it.skipIf(!process.env.GUMPLY_LAYOUT_BENCH)("graph layout benchmark: TS vs Rust/WASM at 1k and 10k pages", () => {
  for (const count of [1000, 10000]) {
    const { nodes, links } = vaultGraph(count);
    const base = layoutInputFor(nodes, links, { centerId: null, width: 1200, height: 800, reducedMotion: false });
    const times: Record<string, number[]> = {};
    for (let round = 0; round < 4; round++) for (const [name, create] of LAYOUTS) {
      const input = { ...base, x: base.x.slice(), y: base.y.slice(), links: base.links.slice() };
      const t = performance.now();
      const layout = create(input);
      while (!layout.tick()) {}
      layout.positions();
      const ms = performance.now() - t;
      (layout as { dispose?: () => void }).dispose?.();
      if (round > 0) (times[name] ??= []).push(ms); // round 0 warms the JIT
    }
    for (const [name, list] of Object.entries(times)) console.log(`[layout-bench] ${count} ${name}: ${list.map((v) => v.toFixed(0)).join(" / ")} ms, best ${Math.min(...list).toFixed(0)} ms`);
  }
}, 600_000);
