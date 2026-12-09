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
      if (/\/api(\/|$)/.test(new URL(url).pathname)) apiRequests.push(url);
      if (url.endsWith('/engine-worker.js')) workerRequests.push(url);
    });

    await boot(page, '?engine-seed=50');
    await appendMarker(page, `B1-3-${Date.now()}`);
    await waitSaved(page);

    expect(workerRequests.length).toBeGreaterThan(0);
    expect(apiRequests).toEqual([]);
    await context.close();
  });

  test('B1-4: a reload mid-autosave leaves the last complete bytes', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page, '?engine-seed=50');

    const saved = `B1-4-saved-${Date.now()}`;
    await appendMarker(page, saved);
    await waitSaved(page);

    // A long marker makes a torn write visible; reload without waiting for the save.
    const inFlight = `B1-4-${'x'.repeat(400)}-${Date.now()}`;
    const saveRequest = page.waitForRequest((request) => request.method() === 'PUT' && request.url().includes('/api/pages/'));
    await appendMarker(page, inFlight);
    await saveRequest;
    await page.reload({ waitUntil: 'load' });
    await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });

    const text = await editorText(page);
    expect(text).toContain(saved);
    if (text.includes('B1-4-x')) expect(text).toContain(inFlight); // never a partial marker

    // The vault is still usable after the crash.
    await appendMarker(page, 'B1-4-after');
    await waitSaved(page);
    await context.close();
  });
});
