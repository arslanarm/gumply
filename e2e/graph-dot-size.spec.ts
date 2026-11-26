import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

/**
 * #t38fvsrw: dots keep their size at ordinary zooms and shrink with the zoom
 * when the view is zoomed far out (so a spread graph at fit doesn't pile its
 * dots into each other), down to a 2 px floor; zooming back in restores them.
 * Sizes come from the dev-only probe `window.__gumplyGraphs[testId]`, which
 * reports each dot's radius as drawn.
 */

interface Probe {
  zoom: () => number;
  nodes: () => Array<{ id: string; r: number }>;
}

const probe = (page: Page) =>
  page.evaluate(() => {
    const graph = (window as unknown as { __gumplyGraphs: Record<string, Probe> }).__gumplyGraphs['graph-canvas']!;
    const nodes = graph.nodes();
    return { zoom: graph.zoom(), radius: Math.max(...nodes.map((node) => node.r)) };
  });

test('zoomed far out, dots shrink with the zoom to a floor; back in, they are full size again', async ({ page, vault }) => {
  test.setTimeout(60_000);
  await vault.seed([
    { title: 'Lantern', content: 'See [[Harbour]] and [[Mill]].' },
    { title: 'Harbour', content: 'See [[Mill]].' },
    { title: 'Mill', content: 'Back to [[Lantern]].' },
  ]);
  await page.goto('/');
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId('graph-canvas');
  await canvas.waitFor({ state: 'attached', timeout: 30_000 });
  await expect(canvas).toHaveAttribute('data-graph-ready', 'true', { timeout: 30_000 });

  const start = await probe(page);
  expect(start.zoom).toBeGreaterThanOrEqual(0.6);
  const full = start.radius;
  expect(full).toBeGreaterThan(2);

  // Zoom out step by step until well below the threshold.
  for (let i = 0; i < 20 && (await probe(page)).zoom > 0.25; i += 1) {
    await page.getByTestId('graph-zoom-out').click();
    await page.waitForTimeout(350);
  }
  const far = await probe(page);
  expect(far.zoom).toBeLessThan(0.3);
  expect(far.radius).toBeLessThan(full);
  expect(far.radius).toBeGreaterThanOrEqual(2);

  await page.getByTestId('graph-fit').click();
  await expect.poll(async () => (await probe(page)).radius, { timeout: 5_000 }).toBe(full);
});
