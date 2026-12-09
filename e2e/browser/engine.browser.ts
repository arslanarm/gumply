import { expect, test, type Page } from '@playwright/test';

/**
 * B1 acceptance tests (plan/web-app §8). The app is served with
 * VITE_GUMPLY_WORKER=1: the Hono engine runs in a Worker over OPFS (or the
 * IndexedDB fallback with ?engine-opfs=0). The vault is invented; no server,
 * no real user files.
 */

const PAGE = 'Page 1';
const PAGE_HASH = `#/${encodeURIComponent(PAGE)}`;

async function boot(page: Page, query: string): Promise<void> {
  await page.goto(`/${query}${PAGE_HASH}`, { waitUntil: 'load' });
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
}

async function appendMarker(page: Page, marker: string): Promise<void> {
  const editor = page.getByTestId('editor-content');
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(` ${marker}`);
}

async function waitSaved(page: Page): Promise<void> {
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
}

async function editorText(page: Page): Promise<string> {
  return page.getByTestId('editor-content').innerText();
}

test.describe('B1: the engine in a Worker', () => {
  test('B1-1 and B1-5: open, edit, save, reload, edit survives (OPFS and IndexedDB)', async ({ browser, browserName }) => {
    for (const [label, query] of [
      ['opfs', `?engine-seed=200`],
      ['indexeddb', `?engine-seed=200&engine-opfs=0`],
    ] as const) {
      const context = await browser.newContext();
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(String(error)));

      await boot(page, query);
      const marker = `B1-${label}-${browserName}-${Date.now()}`;
      await appendMarker(page, marker);
      await waitSaved(page);
      expect(await editorText(page)).toContain(marker);

      await page.reload({ waitUntil: 'load' });
      await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
      expect(await editorText(page)).toContain(marker);

      // The second edit after the reload also persists.
      const second = `${marker}-again`;
      await appendMarker(page, second);
      await waitSaved(page);
      await page.reload({ waitUntil: 'load' });
      await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
      expect(await editorText(page)).toContain(second);
      expect(errors).toEqual([]);

      await context.close();
    }
  });

  test('B1-3: no /api/ request reaches the network', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const apiRequests: string[] = [];
    const workerRequests: string[] = [];
    page.on('request', (request) => {
      const url = request.url();
      const pathname = new URL(url).pathname;
      if (pathname === '/api' || pathname.startsWith('/api/')) apiRequests.push(url);
      if (url.endsWith('/engine-worker.js')) workerRequests.push(url);
    });

    await boot(page, '?engine-seed=50');
    await appendMarker(page, `B1-3-${Date.now()}`);
    await waitSaved(page);

    expect(workerRequests.length).toBeGreaterThan(0);
    expect(apiRequests).toEqual([]);
    await context.close();
  });

  // Smoke test only: it reloads inside the autosave window and checks the
  // vault still opens on a complete page. The deterministic crash proof (a
  // write that flushes a temp then fails before the move, leaving the old
  // complete file) is the unit test `engine-opfs.test.ts`.
  test('B1-4: a reload mid-autosave reopens on a complete page (smoke)', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page, '?engine-seed=50');

    const saved = `B1-4-saved-${Date.now()}`;
    await appendMarker(page, saved);
    await waitSaved(page);

    // Insert a long marker in one input event and reload inside the autosave
    // window. The vault must reopen on the saved marker, and any in-flight
    // marker must be whole — never a truncated one.
    const start = `B1-4-START-${Date.now()}`;
    const inFlight = `${start}-${'x'.repeat(400)}-B1-4-END`;
    const editor = page.getByTestId('editor-content');
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText(` ${inFlight}`);
    await page.waitForTimeout(80);
    await page.reload({ waitUntil: 'load' });
    await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });

    const text = await editorText(page);
    expect(text).toContain(saved);
    if (text.includes(start)) expect(text).toContain('B1-4-END'); // never partial

    // The vault is still usable after the reload.
    await appendMarker(page, 'B1-4-after');
    await waitSaved(page);
    await context.close();
  });
});
