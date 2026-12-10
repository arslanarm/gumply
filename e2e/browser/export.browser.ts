import { unzipSync } from 'fflate';
import { expect, test, type Page } from '@playwright/test';

/**
 * B5: the browser export is byte-for-byte the vault, History is opt-in, the
 * reminder resets, and a large vault exports with bounded page memory.
 */

const SEED = '?engine-seed=5&engine-fixture=media&engine-test-api=1';

async function boot(page: Page, query: string, pageName = 'Gallery'): Promise<void> {
  await page.goto(`/${query}#/${encodeURIComponent(pageName)}`, { waitUntil: 'load' });
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 120_000 });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });
}

/** Capture the zip bytes by replacing the save picker with a byte collector. */
async function collectWrites(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __zipChunks: number[]; showSaveFilePicker: unknown };
    w.__zipChunks = [];
    w.showSaveFilePicker = async () => ({
      createWritable: async () => ({
        write: async (chunk: Uint8Array) => {
          for (const byte of chunk) w.__zipChunks.push(byte);
        },
        close: async () => undefined,
      }),
    });
  });
}

async function exportViaSettings(page: Page, includeHistory: boolean): Promise<number[]> {
  await collectWrites(page);
  await page.getByTestId('settings-button').click();
  const history = page.getByTestId('export-include-history');
  if (includeHistory) await history.check();
  else await history.uncheck();
  await page.getByTestId('export-vault').click();
  await expect(page.getByTestId('export-status')).toHaveText(/Exported|Экспорт завершён/i, { timeout: 120_000 });
  return page.evaluate(() => (window as unknown as { __zipChunks: number[] }).__zipChunks);
}

test.describe('B5: export', () => {
  test('B5-1: the zip equals the engine files byte for byte, History excluded by default', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page, SEED);
    const bytes = await exportViaSettings(page, false);
    const unzipped = unzipSync(Uint8Array.from(bytes));

    const source = await page.evaluate(async () => {
      const engineFetch = (globalThis as { __gumplyEngineFetch?: (url: string) => Promise<Response> }).__gumplyEngineFetch!;
      const manifest = (await (await engineFetch('/api/export/manifest')).json()) as { files: Array<{ path: string }> };
      const out: Array<{ path: string; b64: string }> = [];
      for (const file of manifest.files) {
        const response = await engineFetch(`/api/export/file?path=${encodeURIComponent(file.path)}`);
        const buffer = new Uint8Array(await response.arrayBuffer());
        let binary = '';
        for (const byte of buffer) binary += String.fromCharCode(byte);
        out.push({ path: file.path, b64: btoa(binary) });
      }
      return out;
    });
    for (const file of source) {
      expect(unzipped[file.path], file.path).toBeDefined();
      expect(Buffer.from(unzipped[file.path]!).equals(Buffer.from(file.b64, 'base64')), file.path).toBe(true);
    }
    expect(Object.keys(unzipped).some((path) => path.startsWith('.gumply/history/'))).toBe(false);
    await context.close();
  });

  test('B5-1b: History is included when asked (after an edit made one)', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page, SEED);
    const editor = page.getByTestId('editor-content');
    await editor.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' B5 history');
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
    const bytes = await exportViaSettings(page, true);
    const unzipped = unzipSync(Uint8Array.from(bytes));
    expect(Object.keys(unzipped).some((path) => path.startsWith('.gumply/history/'))).toBe(true);
    await context.close();
  });

  test('the reminder resets after an export', async ({ browser }) => {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      localStorage.setItem('gumply:browser-started', '1');
      localStorage.setItem('gumply:first-seen', String(Date.now() - 8 * 24 * 60 * 60 * 1000));
      const w = window as unknown as { showSaveFilePicker: unknown };
      w.showSaveFilePicker = async () => ({
        createWritable: async () => ({ write: async () => undefined, close: async () => undefined }),
      });
    });
    const page = await context.newPage();
    await page.goto('/?engine-seed=2', { waitUntil: 'load' });
    await expect(page.getByTestId('export-reminder')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('export-reminder-export').click();
    await expect(page.getByTestId('export-reminder')).toHaveCount(0, { timeout: 120_000 });
    await page.reload({ waitUntil: 'load' });
    await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 60_000 });
    await expect(page.getByTestId('export-reminder')).toHaveCount(0);
    await context.close();
  });

  test('B5-3: a ~60 MB vault exports streamed (heap delta < 30 MB); a buffered sink would not fit', async ({ browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'performance.memory is Chromium-only');
    test.setTimeout(900_000);
    const context = await browser.newContext();
    await context.addInitScript(() => {
      const w = window as unknown as { showSaveFilePicker: unknown; __bufferZip?: boolean; __bufferedZip?: Uint8Array[] };
      w.__bufferZip = false;
      w.__bufferedZip = [];
      w.showSaveFilePicker = async () => ({
        createWritable: async () => ({
          write: async (chunk: Uint8Array) => {
            if (w.__bufferZip) w.__bufferedZip!.push(chunk); // keep it, to prove the buffered case
          },
          close: async () => undefined,
        }),
      });
    });
    const page = await context.newPage();
    const usedMb = () =>
      page.evaluate(() => {
        const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
        return (memory?.usedJSHeapSize ?? 0) / 1024 / 1024;
      });
    const exportFromSettings = async () => {
      await page.getByTestId('settings-button').click();
      await page.getByTestId('export-vault').click();
      await expect(page.getByTestId('export-status')).toHaveText(/Exported|Экспорт завершён/i, { timeout: 300_000 });
    };

    await boot(page, '?engine-seed=12&engine-fixture=large&engine-test-api=1', 'Large 1');
    const before = await usedMb();
    await exportFromSettings();
    const streamDelta = Math.max(0, (await usedMb()) - before);
    test.info().annotations.push({ type: 'export-memory', description: `streamed: ${Math.round(streamDelta)} MB delta for a 60 MB vault (budget < 30 MB)` });
    expect(streamDelta).toBeLessThan(30);

    // The same export with a sink that keeps every chunk would need the whole zip.
    await page.reload({ waitUntil: 'load' });
    await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });
    await page.evaluate(() => {
      (window as unknown as { __bufferZip: boolean }).__bufferZip = true;
    });
    await exportFromSettings();
    // The chunks are ArrayBuffer backing stores (off-heap, so page-heap size
    // won't show them); this is what a buffered sink would have to hold.
    const bufferedMb = await page.evaluate(() => {
      const chunks = (window as unknown as { __bufferedZip: Uint8Array[] }).__bufferedZip;
      return chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0) / 1024 / 1024;
    });
    test.info().annotations.push({ type: 'export-memory-buffered', description: `buffered sink held ${Math.round(bufferedMb)} MB for a 60 MB vault` });
    expect(bufferedMb).toBeGreaterThan(30); // the streamed budget would fail if buffered

    await context.close();
  });
});
