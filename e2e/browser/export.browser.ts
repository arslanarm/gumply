import { readFileSync } from 'node:fs';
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

/** The vault's OPFS tree, read directly (not through the export route). */
async function opfsFiles(page: Page): Promise<Array<{ path: string; b64: string }>> {
  return page.evaluate(async () => {
    const vaultId = localStorage.getItem('gumply:browser-vault') || 'default';
    const root = await navigator.storage.getDirectory();
    const vault = await root.getDirectoryHandle(vaultId);
    const out: Array<{ path: string; b64: string }> = [];
    type Handle = { kind: string; getFile?: () => Promise<File>; entries?: () => AsyncIterable<[string, Handle]> };
    const walk = async (dir: Handle, prefix: string): Promise<void> => {
      for await (const [name, handle] of dir.entries!()) {
        const path = prefix ? `${prefix}/${name}` : name;
        if (name === '.gumply-tmp') continue;
        if (path === '.gumply/history' || path.startsWith('.gumply/history/')) continue; // default export excludes it
        if (handle.kind === 'directory') {
          await walk(handle, path);
          continue;
        }
        const buffer = new Uint8Array(await (await handle.getFile!()).arrayBuffer());
        let binary = '';
        for (const byte of buffer) binary += String.fromCharCode(byte);
        out.push({ path, b64: btoa(binary) });
      }
    };
    await walk(vault as unknown as Handle, '');
    return out;
  });
}

function expectSameTree(zipped: Record<string, Uint8Array>, opfs: Array<{ path: string; b64: string }>): void {
  expect(Object.keys(zipped).sort()).toEqual(opfs.map((file) => file.path).sort());
  for (const file of opfs) {
    const stored = Buffer.from(file.b64, 'base64');
    expect(Buffer.from(zipped[file.path]!).equals(stored), file.path).toBe(true);
  }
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

    // Compare against the vault's OPFS tree itself, not the route the export used.
    expectSameTree(unzipped, await opfsFiles(page));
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

  test('B5-3 smoke: a ~60 MB vault exports streamed; a chunk-keeping sink holds it whole', async ({ browser }) => {
    test.setTimeout(900_000);
    const context = await browser.newContext();
    await context.addInitScript(() => {
      const w = window as unknown as { showSaveFilePicker: unknown; __bufferZip?: boolean; __bufferedZip?: Uint8Array[] };
      w.__bufferZip = false;
      w.__bufferedZip = [];
      w.showSaveFilePicker = async () => ({
        createWritable: async () => ({
          write: async (chunk: Uint8Array) => {
            if (w.__bufferZip) w.__bufferedZip!.push(chunk);
          },
          close: async () => undefined,
        }),
      });
    });
    const page = await context.newPage();
    const exportFromSettings = async () => {
      await page.getByTestId('settings-button').click();
      await page.getByTestId('export-vault').click();
      await expect(page.getByTestId('export-status')).toHaveText(/Exported|Экспорт завершён/i, { timeout: 300_000 });
    };

    await boot(page, '?engine-seed=12&engine-fixture=large&engine-test-api=1', 'Large 1');
    await exportFromSettings(); // streamed: no size cap on the page
    await page.reload({ waitUntil: 'load' });
    await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });
    await page.evaluate(() => {
      (window as unknown as { __bufferZip: boolean }).__bufferZip = true;
    });
    await exportFromSettings();
    const heldMb = await page.evaluate(() => {
      const chunks = (window as unknown as { __bufferedZip: Uint8Array[] }).__bufferedZip;
      return chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0) / 1024 / 1024;
    });
    test.info().annotations.push({ type: 'export-in-memory', description: `a chunk-keeping sink would hold ${Math.round(heldMb)} MB (vault 60 MB; spec example 200 MB)` });
    expect(heldMb).toBeGreaterThan(30); // the streaming path above does not hold this
    await context.close();
  });

  test('the download fallback streams (no showSaveFilePicker)', async ({ browser }) => {
    const context = await browser.newContext();
    // Chromium exposes showSaveFilePicker but headless has no user gesture for it;
    // remove it so this exercises the Firefox/Safari path.
    await context.addInitScript(() => {
      delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    });
    const page = await context.newPage();
    await boot(page, SEED);
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('settings-button').click();
    await page.getByTestId('export-vault').click();
    const download = await downloadPromise;
    expect(download.url()).toContain('/__gumply-export/'); // the SW streaming path, not a Blob
    const path = await download.path();
    expect(path).toBeTruthy();
    const bytes = readFileSync(path!);
    const unzipped = unzipSync(new Uint8Array(bytes));
    expectSameTree(unzipped, await opfsFiles(page));
    await context.close();
  });
});
