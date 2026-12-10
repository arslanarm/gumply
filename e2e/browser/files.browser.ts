import { expect, test, type Page } from '@playwright/test';

/**
 * B3: in the browser build, `<img src>`, covers and `fetch(fileUrl())` are
 * served from the engine Worker by the file Service Worker (they never reach
 * the network). Also covers the deeply nested path case (OPFS temp names embed
 * the encoded path).
 */

const MEDIA = '?engine-seed=1&engine-fixture=media&engine-test-api=1';

async function boot(page: Page, hash: string): Promise<void> {
  await page.goto(`/${MEDIA}${hash}`, { waitUntil: 'load' });
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
}

test.describe('B3: file URLs through the Service Worker', () => {
  test('an image and a cover render from the engine, and fetch(fileUrl) works', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page, `#/${encodeURIComponent('Gallery')}`);

    // The app waits for the file SW to control the page before mounting, so a
    // fresh first load already gets its images from the engine (no reload).
    expect(await page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

    const cover = page.getByTestId('page-cover-image');
    await cover.waitFor({ state: 'visible', timeout: 30_000 });
    await expect
      .poll(() => cover.evaluate((img) => (img as HTMLImageElement).naturalWidth), { timeout: 20_000 })
      .toBeGreaterThan(0);

    // `![[attachments/cover.svg]]` becomes an image block.
    const inline = page.getByTestId('image-block-img').first();
    await inline.waitFor({ state: 'visible', timeout: 30_000 });
    await expect
      .poll(() => inline.evaluate((img) => (img as HTMLImageElement).naturalWidth), { timeout: 20_000 })
      .toBeGreaterThan(0);

    const fetched = await page.evaluate(async () => {
      const response = await fetch('/api/files/attachments/cover.svg');
      // This Chromium does not expose Response.fromServiceWorker (probed:
      // undefined), so if it exists it must agree; the SW's own marker header
      // is the proof either way.
      const fromServiceWorker =
        typeof (response as { fromServiceWorker?: () => boolean }).fromServiceWorker === 'function'
          ? (response as { fromServiceWorker: () => boolean }).fromServiceWorker()
          : null;
      return {
        status: response.status,
        type: response.headers.get('content-type'),
        size: (await response.arrayBuffer()).byteLength,
        swMarker: response.headers.get('x-gumply-file-sw') === '1',
        fromServiceWorker,
      };
    });
    expect(fetched.status).toBe(200);
    expect(fetched.type).toContain('svg');
    expect(fetched.size).toBeGreaterThan(0);
    expect(fetched.swMarker).toBe(true);
    if (fetched.fromServiceWorker !== null) expect(fetched.fromServiceWorker).toBe(true);

    await context.close();
  });

  test('a deeply nested page saves and reloads (long OPFS temp names)', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const deep = 'Проекты/2026/Клиенты/Документы/Итоги года по клиенту номер двадцать два';
    await boot(page, `#/${encodeURIComponent(deep)}`);

    const marker = `B3-Deep-${Date.now()}`;
    const editor = page.getByTestId('editor-content');
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(` ${marker}`);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });

    await page.reload({ waitUntil: 'load' });
    await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 60_000 });
    expect(await page.getByTestId('editor-content').innerText()).toContain(marker);
    await context.close();
  });
});
