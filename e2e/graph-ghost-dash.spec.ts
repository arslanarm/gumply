import fs from 'node:fs/promises';
import path from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { API_URL, E2E_VAULT } from './support/env';

/**
 * #znabmb8n, a GUARD (not a fail-first): links to a page not created yet stay
 * dashed when a big graph is zoomed in. Chrome strokes a dashed path in one go
 * and, past ~1-2 M dash intervals, silently strokes it solid: a synthetic page
 * showed one path of 4,000 long dashed segments stroked solid at every zoom
 * (1,000 still dashed; the probe and its numbers are in the #znabmb8n task thread), and on
 * the 10k perf vault zoomed in ~4.6× main drew its ghost links solid. The link
 * picture now cuts every link to the view before pathing it, so its dashed path
 * holds only on-screen lengths. This vault (20 missing pages linked from notes
 * all over the graph, so long dashed links) did NOT cross the cap on main
 * (it passes there too); it guards that the cut keeps the dashes, and would
 * catch a change that brings back one huge dashed path at this size or less.
 */
const NOTES = 5_200; // over STREAM_MAX_NODES; each note links to two of 20 missing pages
const MISSING = 20;

test.afterEach(async ({ request }) => {
  await fs.rm(path.join(E2E_VAULT, 'Dash'), { recursive: true, force: true });
  await expect
    .poll(async () => (await api.listPages(request)).some((meta) => meta.id.startsWith('Dash/')), { timeout: 60_000 })
    .toBe(false);
});

async function writeVault(request: APIRequestContext): Promise<void> {
  await fs.mkdir(path.join(E2E_VAULT, 'Dash'), { recursive: true });
  for (let i = 0; i < NOTES; i += 200) {
    await Promise.all(
      Array.from({ length: Math.min(200, NOTES - i) }, (_, j) => {
        const n = i + j;
        const base = Math.floor(n / 20) * 20;
        const body = `See [[Dot ${base + ((n - base + 1) % 20)}]], [[Unwritten ${n % MISSING}]] and [[Unwritten ${(n * 7 + 3) % MISSING}]].\n`;
        return fs.writeFile(path.join(E2E_VAULT, 'Dash', `Dot ${n}.md`), body);
      }),
    );
  }
  await expect
    .poll(async () => (await api.listPages(request)).filter((meta) => meta.id.startsWith('Dash/')).length, { timeout: 120_000 })
    .toBe(NOTES);
  await expect.poll(async () => (await request.get(`${API_URL}/api/pages`)).headers()['x-gumply-syncing'] ?? 'off', { timeout: 30_000 }).toBe('off');
}

interface ProbeNode {
  id: string;
  x: number;
  y: number;
  r: number;
}

const probeNodes = (page: Page) =>
  page.evaluate(() => (window as unknown as { __gumplyGraphs: Record<string, { nodes: () => ProbeNode[] }> }).__gumplyGraphs['graph-canvas']!.nodes());

interface GraphLinks {
  links: Array<{ source: string; target: string }>;
  unresolved: Array<{ source: string; targetTitle: string }>;
}

type Point = [number, number];

/** Another link's line within this many px fills a dashed line's gaps (bundles to one missing page run ~0.2 px apart). */
const CLEAR_PX = 4;
/** The clear stretch measured, in px at 8×: ~21 dash periods (4 + 3 px), so ~42 ink edges when dashed. */
const MIN_STRETCH = 150;

/**
 * #tjyfch6t: the longest stretch of any ghost link with no other link's line within CLEAR_PX, and no dot within
 * its radius + 4 px, from the links' geometry (straight lines between dots' centres), not their pixels, so a
 * solid stroke can't make a stretch look clear. Positions are scaled by `scale` about the origin first (the
 * stretch as it will be at that zoom); `view`, when given, keeps only points 4 px inside it. Points are 1 px apart.
 */
function longestClearStretch(graph: GraphLinks, nodes: ProbeNode[], scale: number, view?: { width: number; height: number }) {
  const at = new Map(nodes.map((node) => [node.id, { ...node, x: node.x * scale, y: node.y * scale }]));
  type Segment = { from: ProbeNode; to: ProbeNode };
  const segments: Segment[] = [];
  const ghosts: Segment[] = [];
  for (const link of graph.links) {
    const from = at.get(link.source);
    const to = at.get(link.target);
    if (from && to) segments.push({ from, to });
  }
  for (const pair of graph.unresolved) {
    const from = at.get(pair.source);
    const to = at.get(`ghost:${pair.targetTitle.trim().toLowerCase()}`);
    if (!from || !to) continue;
    const segment = { from, to };
    segments.push(segment);
    ghosts.push(segment);
  }
  // A coarse grid of the segments, so each point is checked against the few lines near it.
  const CELL = 20;
  const grid = new Map<string, Segment[]>();
  for (const segment of segments) {
    const steps = Math.ceil(Math.hypot(segment.to.x - segment.from.x, segment.to.y - segment.from.y) / (CELL / 2)) + 1;
    const cells = new Set<string>();
    for (let k = 0; k <= steps; k += 1) {
      const cx = Math.floor((segment.from.x + ((segment.to.x - segment.from.x) * k) / steps) / CELL);
      const cy = Math.floor((segment.from.y + ((segment.to.y - segment.from.y) * k) / steps) / CELL);
      for (let i = -1; i <= 1; i += 1) for (let j = -1; j <= 1; j += 1) cells.add(`${cx + i},${cy + j}`);
    }
    for (const cell of cells) {
      const list = grid.get(cell);
      if (list) list.push(segment);
      else grid.set(cell, [segment]);
    }
  }
  const distance = (x: number, y: number, { from, to }: Segment) => {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length2 = dx * dx + dy * dy;
    const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - from.x) * dx + (y - from.y) * dy) / length2));
    return Math.hypot(from.x + t * dx - x, from.y + t * dy - y);
  };
  const dots = [...at.values()];
  let best: { link: Segment; points: Point[] } = { link: ghosts[0]!, points: [] };
  for (const link of ghosts) {
    const steps = Math.ceil(Math.hypot(link.to.x - link.from.x, link.to.y - link.from.y));
    let run: Point[] = [];
    for (let k = 0; k <= steps + 1; k += 1) {
      const x = link.from.x + ((link.to.x - link.from.x) * k) / steps;
      const y = link.from.y + ((link.to.y - link.from.y) * k) / steps;
      const clear =
        k <= steps &&
        (!view || (x >= 4 && y >= 4 && x <= view.width - 4 && y <= view.height - 4)) &&
        !(grid.get(`${Math.floor(x / CELL)},${Math.floor(y / CELL)}`) ?? []).some((other) => other !== link && distance(x, y, other) < CLEAR_PX) &&
        !dots.some((d) => Math.abs(d.x - x) < d.r * scale + 4 && Math.abs(d.y - y) < d.r * scale + 4 && Math.hypot(d.x - x, d.y - y) < d.r * scale + 4);
      if (clear) {
        run.push([x, y]);
        continue;
      }
      if (run.length > best.points.length) best = { link, points: run };
      run = [];
    }
  }
  return { from: best.link.from.id, to: best.link.to.id, points: best.points, ghostLinks: ghosts.length };
}

test('guard: ghost links stay dashed when a big graph is zoomed in 8×', async ({ page, request }) => {
  test.setTimeout(420_000);
  await writeVault(request);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/');
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId('graph-canvas');
  await canvas.waitFor({ state: 'attached', timeout: 60_000 });
  await expect(canvas).toHaveAttribute('data-graph-layout', 'worker', { timeout: 60_000 });
  await expect(canvas).toHaveAttribute('data-graph-ready', 'true', { timeout: 300_000 });
  await expect(canvas).not.toHaveAttribute('data-graph-arranging', 'true');
  await page.waitForTimeout(2_000);
  const box = (await canvas.boundingBox())!;
  const graph = (await (await request.get(`${API_URL}/api/graph`)).json()) as GraphLinks;

  // #tjyfch6t: where to zoom. Links to one missing page run in bundles a fraction of a px apart, and another
  // link's line in a dashed one's gaps makes it read as nearly solid (20 ink edges over 918 samples about the
  // centre with the Rust layout), so the guard zooms about the middle of the longest stretch of ghost link
  // that will be clear of every other link at 8×. Which stretch that is depends on the layout; this keeps the
  // threshold about the dashes, not about where the layout happens to put the links.
  const planned = longestClearStretch(graph, await probeNodes(page), 8);
  expect(planned.points.length, `a stretch of ghost link clear of every other link by ${CLEAR_PX} px at 8× (of ${planned.ghostLinks})`).toBeGreaterThanOrEqual(MIN_STRETCH);
  const [mx, my] = planned.points[Math.floor(planned.points.length / 2)]!;

  // 8× about that point (d3-zoom: ×2 per 500 of wheel delta), then rest with the pointer off every node.
  await page.mouse.move(box.x + mx / 8, box.y + my / 8);
  for (let i = 0; i < 3; i += 1) {
    await page.mouse.wheel(0, -500);
    await page.waitForTimeout(400);
  }
  await page.mouse.move(box.x + 2, box.y + 2);
  await page.waitForTimeout(3_000);

  // The clear stretch as drawn now (the probe's screen positions), inside the view and away from any dot.
  const stretch = longestClearStretch(graph, await probeNodes(page), 1, box);
  expect(stretch.points.length, `a stretch of ghost link in the zoomed view clear of every other link by ${CLEAR_PX} px`).toBeGreaterThanOrEqual(MIN_STRETCH);

  // Sample the canvas's own pixels (alpha: the canvas is transparent where nothing is drawn) along that stretch,
  // and count where ink starts or stops. A point is inked when any pixel within 1 px across the line is: the line
  // is about 1 px wide and antialiased, so one rounded pixel steps on and off a slanted solid line; the dashes'
  // gaps run along it, and no other link is within CLEAR_PX.
  const transitions = await page.evaluate(({ points, width }) => {
    const el = document.querySelector('[data-testid="graph-canvas"] canvas') as HTMLCanvasElement;
    const ratio = el.width / width;
    const image = el.getContext('2d')!.getImageData(0, 0, el.width, el.height).data;
    const [x0, y0] = points[0]!;
    const [x1, y1] = points[points.length - 1]!;
    const length = Math.hypot(x1 - x0, y1 - y0) || 1;
    const [nx, ny] = [-(y1 - y0) / length, (x1 - x0) / length];
    const alpha = (x: number, y: number) => image[(Math.round(y * ratio) * el.width + Math.round(x * ratio)) * 4 + 3]!;
    let edges = 0;
    let previous: boolean | null = null;
    for (const [x, y] of points) {
      const inked = [-1, -0.5, 0, 0.5, 1].some((d) => alpha(x + nx * d, y + ny * d) > 8);
      if (previous !== null && inked !== previous) edges += 1;
      previous = inked;
    }
    return edges;
  }, { points: stretch.points, width: box.width });

  test.info().annotations.push({
    type: 'dashes',
    description: `${transitions} ink edges over ${stretch.points.length} px clear along ${stretch.from} → ${stretch.to} (planned ${planned.from} → ${planned.to}, ${planned.points.length} px)`,
  });
  // Dashed: the ink comes and goes every few px (a 7 px period). Solid: next to no edges.
  expect(transitions).toBeGreaterThan(20);
});
