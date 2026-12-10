import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, unzipSync } from 'fflate';
import { expect, test, type Page } from '@playwright/test';

/**
 * B6: import creates a new browser vault. Covers export→import byte equality,
 * an Obsidian-style folder, case-only clashes, and a zip-slip entry leaving
 * the vault list untouched.
 */

const MEDIA = '?engine-seed=5&engine-fixture=media&engine-test-api=1';

async function boot(page: Page, query = MEDIA, pageName = 'Gallery'): Promise<void> {
  await page.goto(`/${query}#/${encodeURIComponent(pageName)}`, { waitUntil: 'load' });
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 120_000 });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });
}

async function exportBytes(page: Page): Promise<Uint8Array> {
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
  await page.getByTestId('settings-button').click();
  await page.getByTestId('export-vault').click();
  await expect(page.getByTestId('export-status')).toHaveText(/Exported|Экспорт завершён/i, { timeout: 120_000 });
  const bytes = await page.evaluate(() => (window as unknown as { __zipChunks: number[] }).__zipChunks);
  return Uint8Array.from(bytes);
}

async function importZipAndReload(page: Page, bytes: Uint8Array): Promise<void> {
  // The popover may already be open (the export step opened it): don't toggle it shut.
  if ((await page.getByTestId('import-zip-input').count()) === 0) await page.getByTestId('settings-button').click();
  const navigation = page.waitForNavigation({ waitUntil: 'load', timeout: 180_000 });
  await page.getByTestId('import-zip-input').setInputFiles({ name: 'vault.zip', mimeType: 'application/zip', buffer: Buffer.from(bytes) }, { force: true });
  await navigation;
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 120_000 });
}

async function engineFiles(page: Page): Promise<Array<{ path: string; b64: string }>> {
  return page.evaluate(async () => {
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
}

function zipOf(files: Record<string, string>): Uint8Array {
  const zippable: Record<string, Uint8Array> = {};
  for (const [path, text] of Object.entries(files)) zippable[path] = new TextEncoder().encode(text);
  return zipSync(zippable);
}

test.describe('B6: import', () => {
  test('B6-1: export → import gives a byte-identical tree in a new vault', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page);
    const zip = await exportBytes(page);
    const exported = unzipSync(zip);
    const before = await page.evaluate(() => localStorage.getItem('gumply:browser-vault'));
    await importZipAndReload(page, zip);
    const after = await page.evaluate(() => localStorage.getItem('gumply:browser-vault'));
    expect(after).not.toBe(before); // a new vault became active

    const files = await engineFiles(page);
    // Path sets in both directions: no exported file missing, no extra seeded file.
    expect(files.map((file) => file.path).sort()).toEqual(Object.keys(exported).sort());
    for (const [path, bytes] of Object.entries(exported)) {
      const imported = files.find((file) => file.path === path)!;
      expect(Buffer.from(imported.b64, 'base64').equals(Buffer.from(bytes)), path).toBe(true);
    }
    await context.close();
  });

  test('B6-2: an Obsidian-style vault imports and keeps .obsidian/', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page, '?engine-seed=2&engine-test-api=1', 'Page 1');
    const zip = zipOf({ '.obsidian/app.json': '{}', '.obsidian/workspace.json': '{"x":1}', 'Note.md': '# Note\n' });
    await importZipAndReload(page, zip);
    const paths = (await engineFiles(page)).map((file) => file.path);
    expect(paths).toContain('.obsidian/app.json');
    expect(paths).toContain('Note.md');
    await context.close();
  });

  test('B6-3: case-only clashes become conflict copies', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page, '?engine-seed=2&engine-test-api=1', 'Page 1');
    await importZipAndReload(page, zipOf({ 'Note.md': 'one', 'note.md': 'two' }));
    const files = await engineFiles(page);
    const paths = files.map((file) => file.path);
    expect(paths).toContain('Note.md');
    expect(paths).toContain('note (imported copy 2).md');
    expect(Buffer.from(files.find((file) => file.path === 'note (imported copy 2).md')!.b64, 'base64').toString()).toBe('two');
    await context.close();
  });

  test('a folder imports as a new vault (top folder stripped)', async ({ browser }) => {
    const dir = await mkdtemp(join(tmpdir(), 'gumply-import-folder-'));
    try {
      await mkdir(join(dir, 'My Vault', '.obsidian'), { recursive: true });
      await writeFile(join(dir, 'My Vault', 'Note.md'), '# Note\n');
      await writeFile(join(dir, 'My Vault', '.obsidian', 'app.json'), '{}');

      const context = await browser.newContext();
      const page = await context.newPage();
      await boot(page, '?engine-seed=2&engine-test-api=1', 'Page 1');
      await page.getByTestId('settings-button').click();
      const navigation = page.waitForNavigation({ waitUntil: 'load', timeout: 180_000 });
      await page.getByTestId('import-folder-input').setInputFiles(join(dir, 'My Vault'), { force: true });
      await navigation;
      await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 120_000 });

      const paths = (await engineFiles(page)).map((file) => file.path);
      expect(paths).toContain('Note.md');
      expect(paths).toContain('.obsidian/app.json');
      await context.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('B6-4: a quota error mid-file aborts and leaves no vault directory', async ({ browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'stubbing OPFS createWritable is Chromium-only here');
    const context = await browser.newContext();
    await context.addInitScript(() => {
      const proto = (globalThis as unknown as { FileSystemFileHandle?: { prototype: { createWritable: (...args: unknown[]) => Promise<Record<string, unknown>> } } })
        .FileSystemFileHandle?.prototype;
      if (!proto) return;
      const original = proto.createWritable;
      let writes = 0;
      proto.createWritable = function (this: unknown, ...args: unknown[]) {
        return original.apply(this, args).then((writable) => {
          const write = (writable as { write: (chunk: unknown) => Promise<void> }).write.bind(writable);
          (writable as { write: (chunk: unknown) => Promise<void> }).write = async (chunk: unknown) => {
            writes += 1;
            if (writes === 3) throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
            return write(chunk);
          };
          return writable;
        });
      };
    });
    const page = await context.newPage();
    await boot(page, '?engine-seed=2&engine-test-api=1', 'Page 1');
    const dirs = () =>
      page.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const names: string[] = [];
        for await (const [name] of (root as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries()) names.push(name);
        return names.sort();
      });
    const before = await dirs();

    await page.getByTestId('settings-button').click();
    await page.getByTestId('import-zip-input').setInputFiles(
      {
        name: 'quota.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from(zipOf({ 'A.md': 'a', 'B.bin': 'x'.repeat(512 * 1024) })),
      },
      { force: true },
    );
    await expect(page.getByTestId('import-status')).toHaveText(/Not enough browser storage|Не хватает/i, { timeout: 60_000 });
    expect(await dirs()).toEqual(before); // the half-made vault directory is gone
    await context.close();
  });

  test('zip-slip is refused and leaves the vault list unchanged', async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await boot(page, '?engine-seed=2&engine-test-api=1', 'Page 1');
    const before = await page.evaluate(() => localStorage.getItem('gumply:browser-vaults'));
    await page.getByTestId('settings-button').click();
    await page.getByTestId('import-zip-input').setInputFiles(
      {
        name: 'evil.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from(zipOf({ '../evil.md': 'x' })),
      },
      { force: true },
    );
    await expect(page.getByTestId('import-status')).toHaveText(/failed|Не удалось/i, { timeout: 30_000 });
    expect(await page.evaluate(() => localStorage.getItem('gumply:browser-vaults'))).toBe(before);
    await context.close();
  });
});
