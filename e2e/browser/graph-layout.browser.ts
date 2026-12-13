import { expect, test } from '@playwright/test';

/**
 * #tjyfch6t (Rust phase 1): a big graph is laid out by the Rust crate, as WASM in the
 * layout worker, in each browser. 1,601 linked pages are over the worker threshold
 * (1,500); the graph settles only on the worker's own "done", and a module that didn't
 * load would show the graph's "couldn't be arranged" notice and log graph_layout_*.
 */
test('a big graph is laid out by the Rust layout module and settles', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext();
  const page = await context.newPage();
  const failures: string[] = [];
  page.on('console', (message) => {
    if (/graph_layout_/.test(message.text())) failures.push(message.text());
  });
  await page.goto('/?engine-seed=1600', { waitUntil: 'load' });
  // Seeding 1,601 pages into OPFS takes ~86 s in Firefox here (a few s in Chromium).
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 150_000 });
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId('graph-canvas');
  await canvas.waitFor({ state: 'attached', timeout: 60_000 });
  await expect(canvas).toHaveAttribute('data-graph-layout', 'worker', { timeout: 60_000 });
  await expect(canvas).toHaveAttribute('data-graph-engine', 'stopped', { timeout: 120_000 });
  await expect(canvas).toHaveAttribute('data-graph-ready', 'true');
  await expect(page.getByTestId('graph-layout-failed')).toHaveCount(0);
  expect(failures).toEqual([]);
  await context.close();
});

test("a layout module that can't load: the graph says so, with the log code, and shows its pages", async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext();
  // The worker fetches the module's binary; refuse it, as a blocked or missing file would.
  // Only the binary: the dev server's `…wasm?url` is a JS module the worker imports, and
  // refusing it fails the whole worker (graph_layout_worker_failed, also shown, but not this case).
  await context.route(/gumply_graph_layout_wasm_bg[^/?]*\.wasm$/, (route) => route.abort());
  const page = await context.newPage();
  const logged: string[] = [];
  page.on('console', (message) => {
    if (/graph_layout_/.test(message.text())) logged.push(message.text());
  });
  await page.goto('/?engine-seed=1600', { waitUntil: 'load' });
  // Seeding 1,601 pages into OPFS takes ~86 s in Firefox here (a few s in Chromium).
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 150_000 });
  await page.getByTestId('sidebar-graph').click();
  const canvas = page.getByTestId('graph-canvas');
  await canvas.waitFor({ state: 'attached', timeout: 60_000 });
  const notice = page.getByTestId('graph-layout-failed');
  await expect(notice).toBeVisible({ timeout: 60_000 });
  await expect(notice).toHaveAttribute('role', 'alert');
  await expect(notice).toHaveAttribute('data-code', 'graph_layout_wasm_failed');
  await expect(notice).toContainText('graph_layout_wasm_failed');
  // Not stuck "arranging": the pages are drawn where they started, and the graph is usable.
  await expect(canvas).toHaveAttribute('data-graph-ready', 'true');
  await expect(canvas).not.toHaveAttribute('data-graph-arranging', 'true');
  expect(logged.some((text) => text.includes('graph_layout_wasm_failed'))).toBe(true);
  await context.close();
});
