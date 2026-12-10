import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

/**
 * B-E2E-1 (plan/web-app §8): a fresh profile tries the demo, edits a page,
 * exports the vault through the UI, imports that zip as a second vault through
 * the UI, and both vaults show the edit. The second vault is named after the
 * zip. Chromium is required; it needs real downloads and the file-SW fallback.
 */

async function demoBoot(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/', { waitUntil: 'load' });
  await page.getByTestId('browser-start-demo').click();
  await expect(page.getByTestId('browser-persist-result')).toBeVisible();
  await page.getByTestId('browser-first-run-continue').click();
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 120_000 });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });
  return page;
}

async function editWelcome(page: Page, marker: string): Promise<void> {
  const editor = page.getByTestId('editor-content');
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(` ${marker}`);
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
  expect(await editor.innerText()).toContain(marker);
}

async function activeVault(page: Page): Promise<string> {
  return page.evaluate(() => localStorage.getItem('gumply:browser-vault') ?? 'default');
}

async function switchVault(page: Page, id: string): Promise<void> {
  const navigation = page.waitForNavigation({ waitUntil: 'load', timeout: 120_000 });
  await page.getByTestId('vault-switcher-button').click();
  await page.locator(`[data-testid="vault-switcher-item"][data-vault-id="${id}"]`).click();
  await navigation;
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });
}

test('B-E2E-1: demo → edit → export → import as a second vault; both show the edit', async ({ browser, browserName }) => {
  test.skip(browserName === 'webkit', 'streamed downloads are not exercised in WebKit');
  const context = await browser.newContext({ acceptDownloads: true });
  // Use the no-showSaveFilePicker path, so the export arrives as a download we
  // can feed into the import input (the real UI path throughout).
  await context.addInitScript(() => {
    delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  const page = await demoBoot(context);

  const marker = `E2E-FLOW-${Date.now()}`;
  await editWelcome(page, marker);
  const firstVault = await activeVault(page);

  // Export through Settings; the zip comes from the SW streamed download.
  const downloadPromise = page.waitForEvent('download', { timeout: 120_000 });
  await page.getByTestId('settings-button').click();
  await page.getByTestId('export-vault').click();
  const download = await downloadPromise;
  // Chromium streams through the file Service Worker; Firefox may take the Blob
  // fallback. Both are real UI exports; the zip name and contents are checked below.
  expect(download.url()).toMatch(/\/__gumply-export\/|^blob:/);
  const zipPath = await download.path();
  expect(zipPath).toBeTruthy();
  const zipBytes = readFileSync(zipPath!);
  const zipName = download.suggestedFilename();
  expect(zipName).toMatch(/\.zip$/);

  // Import that zip through Settings; it reloads into the new vault.
  if ((await page.getByTestId('import-zip-input').count()) === 0) await page.getByTestId('settings-button').click();
  const navigation = page.waitForNavigation({ waitUntil: 'load', timeout: 180_000 });
  await page.getByTestId('import-zip-input').setInputFiles({ name: zipName, mimeType: 'application/zip', buffer: zipBytes });
  await navigation;
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 120_000 });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });

  // The imported vault shows the edit and is named after the zip.
  expect(await page.getByTestId('editor-content').innerText()).toContain(marker);
  const secondVault = await activeVault(page);
  expect(secondVault).not.toBe(firstVault);
  const registry = await page.evaluate(
    () => JSON.parse(localStorage.getItem('gumply:browser-vaults') ?? '[]') as Array<{ id: string; name: string }>,
  );
  expect(registry.find((vault) => vault.id === secondVault)?.name).toBe(zipName.replace(/\.zip$/, ''));

  // Back to the original vault: the edit is there too.
  await switchVault(page, firstVault);
  expect(await page.getByTestId('editor-content').innerText()).toContain(marker);

  // And the imported vault still has it.
  await switchVault(page, secondVault);
  expect(await page.getByTestId('editor-content').innerText()).toContain(marker);

  await context.close();
});
