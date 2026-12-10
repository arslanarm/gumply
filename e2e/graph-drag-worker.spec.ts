import fs from 'node:fs/promises';
import path from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { API_URL, E2E_VAULT } from './support/env';

/**
 * #55nncqiu review (Must): a drag on a worker-laid (big) graph releases its
 * group simulation on pointer-up, so the frame loop ends and the drag state
 * clears. Without `sim.release()` the loop never settles (a permanent rAF loop
 * that reheats the graph every frame and keeps `bigDragRef` set).
 */
const NOTES = 1_600;

async function seedBig(page: Page, request: APIRequestContext): Promise<void> {
  await fs.mkdir(path.join(E2E_VAULT, 'Many'), { recursive: true });
  for (let i = 0; i < NOTES; i += 100) {
    await Promise.all(
      Array.from({ length: Math.min(100, NOTES - i) }, (_, j) => {
        const n = i + j;
        const base = Math.floor(n / 20) * 20;
        return fs.writeFile(path.join(E2E_VAULT, 'Many', `Note ${n}.md`), `See [[Note ${base + ((n - base + 1) % 20)}]] and [[Note ${(n + 97) % NOTES}]].\n`);
      }),
    );
  }
  await expect.poll(async () => (await api.listPages(request)).filter((meta) => meta.id.startsWith('Many/')).length, { timeout: 90_000 }).toBe(NOTES);
  await expect.poll(async () => (await request.get(`${API_URL}/api/pages`)).headers()['x-gumply-syncing'] ?? 'off', { timeout: 20_000 }).toBe('off');
  void page;
}

test('#55nncqiu: a big-graph drag settles after release (the group loop ends)', async ({ page, request }) => {
  test.setTimeout(300_000);
  await seedBig(page, request);

  await page.goto('/');
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId('graph-canvas');
  await canvas.waitFor({ state: 'attached', timeout: 90_000 });
  await expect(canvas).toHaveAttribute('data-graph-layout', 'worker', { timeout: 90_000 });
  await expect(canvas).toHaveAttribute('data-graph-ready', 'true', { timeout: 180_000 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 90_000 });

  const at = await page.evaluate(() => {
    const box = document.querySelector('[data-testid="graph-canvas"]')!.getBoundingClientRect();
    const probe = (window as unknown as { __gumplyGraphs?: Record<string, { nodes(): Array<{ id: string; x: number; y: number }> }> }).__gumplyGraphs?.['graph-canvas'];
    const nodes = (probe?.nodes() ?? []).filter((node) => Number.isFinite(node.x) && Number.isFinite(node.y));
    const cx = box.width / 2;
    const cy = box.height / 2;
    const best = nodes.reduce((a, b) => (Math.hypot(a.x - cx, a.y - cy) <= Math.hypot(b.x - cx, b.y - cy) ? a : b));
    return { x: box.x + best.x, y: box.y + best.y, id: best.id };
  });

  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 6, at.y + 6);
  await expect(canvas).toHaveAttribute('data-graph-bigdrag', '1', { timeout: 10_000 });
  for (let i = 1; i <= 20; i += 1) await page.mouse.move(at.x + 6 + i * 3, at.y + 6 + Math.sin(i / 5) * 30);
  await page.mouse.up();

  // Released: the group settles and the loop clears its state (would never happen without release()).
  await expect(canvas).not.toHaveAttribute('data-graph-bigdrag', { timeout: 30_000 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 30_000 });
});
