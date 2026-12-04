import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #5gui4ery (@kaktuzz): "Weightless" turns off the pull to the centre; a soft
 * boundary keeps the dots in view and a gentle drift makes them float. Off by
 * default, saved with the other graph settings, and never drifting with
 * reduced motion.
 */

const GUMPLY_GRAPH = path.join(E2E_VAULT, '.gumply', 'graph.json');

function cleanup() {
  rmSync(GUMPLY_GRAPH, { force: true });
}
test.beforeEach(cleanup);
test.afterEach(cleanup);

const seed = (vault: { seed: (pages: Array<{ title: string; content?: string }>) => Promise<unknown> }) =>
  vault.seed([
    { title: 'Hub', content: 'See [[Alpha]], [[Beta]], [[Gamma]], [[Delta]] and [[Epsilon]].' },
    { title: 'Alpha', content: 'Back to [[Hub]].' },
    { title: 'Beta', content: 'Back to [[Hub]].' },
    { title: 'Gamma', content: 'Back to [[Hub]].' },
    { title: 'Delta', content: 'Back to [[Hub]].' },
    { title: 'Epsilon', content: 'Back to [[Hub]].' },
  ]);

async function openForces(page: Page) {
  await page.getByTestId('graph-panel-toggle').click();
  const toggle = page.getByTestId('graph-forces-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
}

async function openGraph(page: Page) {
  await page.goto('/');
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId('graph-canvas');
  await canvas.waitFor({ state: 'attached' });
  await expect(canvas).toHaveAttribute('data-graph-ready', 'true', { timeout: 20_000 });
  return canvas;
}

type ProbeNode = { id: string; x: number; y: number };
async function positions(page: Page): Promise<ProbeNode[]> {
  return page.evaluate(() => {
    const probe = (window as unknown as { __gumplyGraphs?: Record<string, { nodes: () => ProbeNode[] }> }).__gumplyGraphs?.['graph-canvas'];
    return probe ? probe.nodes() : [];
  });
}

/** The furthest any dot moved between two samples, in page px. */
async function furthestMove(page: Page, ms: number): Promise<number> {
  const before = await positions(page);
  await page.waitForTimeout(ms);
  const after = await positions(page);
  const at = new Map(after.map((node) => [node.id, node]));
  let furthest = 0;
  for (const node of before) {
    const now = at.get(node.id);
    if (!now) continue;
    furthest = Math.max(furthest, Math.hypot(now.x - node.x, now.y - node.y));
  }
  return furthest;
}

const savedWeightless = () =>
  existsSync(GUMPLY_GRAPH) ? (JSON.parse(readFileSync(GUMPLY_GRAPH, 'utf8')) as { weightless?: boolean }).weightless ?? null : null;

test('Weightless is off by default, saved once on and kept after a reload; then the dots drift', async ({ page, vault }) => {
  test.setTimeout(60_000);
  await seed(vault);
  const canvas = await openGraph(page);
  await expect(canvas).toHaveAttribute('data-graph-weightless', 'false');
  await openForces(page);

  const toggle = page.getByTestId('graph-weightless');
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(canvas).toHaveAttribute('data-graph-weightless', 'true');
  await expect.poll(savedWeightless, { timeout: 5_000 }).toBe(true);

  await page.reload();
  await openGraph(page);
  await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-graph-weightless', 'true');
  await openForces(page);
  await expect(page.getByTestId('graph-weightless')).toBeChecked();

  // Let the first layout and its fit finish, then the drift should still move the dots.
  await page.waitForTimeout(1_500);
  expect(await furthestMove(page, 1_200)).toBeGreaterThan(0.5);

  // Turning it off goes back to the normal, settling layout (and is saved off too).
  await page.getByTestId('graph-weightless').click();
  await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-graph-weightless', 'false');
  await expect.poll(savedWeightless, { timeout: 5_000 }).toBe(false);
  await expect(page.getByTestId('graph-canvas')).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 15_000 });
});

test('with reduced motion Weightless keeps the layout still', async ({ page, vault }) => {
  test.setTimeout(60_000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await seed(vault);
  const canvas = await openGraph(page);
  await openForces(page);
  await page.getByTestId('graph-weightless').click();
  await expect(canvas).toHaveAttribute('data-graph-weightless', 'true');
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 20_000 });
  await page.waitForTimeout(500);
  expect(await furthestMove(page, 1_200)).toBeLessThan(0.5);
});
