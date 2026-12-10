import { expect, test, type Page } from '@playwright/test';

/**
 * B3's browser vault switcher: list, switch, create, rename and delete, and
 * the vaults stay separate (an edit in one is not in the other).
 */

async function demoBoot(page: Page): Promise<void> {
  await page.goto('/', { waitUntil: 'load' });
  await page.getByTestId('browser-start-demo').click();
  await expect(page.getByTestId('browser-persist-result')).toBeVisible();
  await page.getByTestId('browser-first-run-continue').click();
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 120_000 });
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });
}

async function openSwitcher(page: Page): Promise<void> {
  if ((await page.getByTestId('vault-switcher').count()) === 0) await page.getByTestId('vault-switcher-button').click();
  await page.getByTestId('vault-switcher').waitFor({ state: 'visible' });
}

async function switchTo(page: Page, id: string): Promise<void> {
  await openSwitcher(page);
  const navigation = page.waitForNavigation({ waitUntil: 'load', timeout: 120_000 });
  await page.locator(`[data-testid="vault-switcher-item"][data-vault-id="${id}"]`).click();
  await navigation;
}

test('vault switcher: create, keep vaults apart, switch back, rename, delete', async ({ browser, browserName }) => {
  test.skip(browserName === 'webkit', 'not exercised in WebKit yet');
  const context = await browser.newContext();
  const page = await context.newPage();
  await demoBoot(page);

  const marker = `SWITCH-${Date.now()}`;
  const editor = page.getByTestId('editor-content');
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(` ${marker}`);
  // Type a second marker and switch at once (no "saved" wait): the switcher must
  // flush pending saves before reloading.
  const lateMarker = `${marker}-LATE`;
  await page.keyboard.insertText(` ${lateMarker}`);

  const firstVault = await page.evaluate(() => localStorage.getItem('gumply:browser-vault') ?? 'default');

  // Create a second, empty vault through the UI.
  await openSwitcher(page);
  await page.getByTestId('vault-switcher-new-name').fill('Second vault');
  const createNavigation = page.waitForNavigation({ waitUntil: 'load', timeout: 120_000 });
  await page.getByTestId('vault-switcher-create').click();
  await createNavigation;
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 120_000 });
  // The new vault is empty. The URL still names the old page, so the main area
  // shows "page doesn't exist"; the sidebar is the reliable emptiness signal.
  await expect(page.getByTestId('page-tree')).toContainText(/No pages yet|Пока нет/i, { timeout: 30_000 });
  await expect(page.getByTestId('editor-content')).toHaveCount(0);

  const secondVault = await page.evaluate(() => localStorage.getItem('gumply:browser-vault') ?? 'default');
  expect(secondVault).not.toBe(firstVault);

  // Back to the first vault: the edit is still there (switching keeps them apart).
  await switchTo(page, firstVault);
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });
  const firstText = await page.getByTestId('editor-content').innerText();
  expect(firstText).toContain(marker);
  expect(firstText).toContain(lateMarker); // the unsaved edit was flushed before the switch

  // Rename the second vault; a space typed in the input must not switch vaults.
  await openSwitcher(page);
  const secondRow = page.locator(`[data-testid="vault-switcher-row"][data-vault-id="${secondVault}"]`);
  await secondRow.getByTestId('vault-switcher-rename').click();
  const renameInput = page.getByTestId('vault-switcher-rename-input');
  await renameInput.fill('Work');
  await renameInput.press('Space');
  await renameInput.type('notes');
  await page.getByTestId('vault-switcher-rename-save').click();
  await expect
    .poll(async () =>
      page.evaluate(
        (id) =>
          (JSON.parse(localStorage.getItem('gumply:browser-vaults') ?? '[]') as Array<{ id: string; name: string }>).find(
            (vault) => vault.id === id,
          )?.name,
        secondVault,
      ),
    )
    .toBe('Work notes');

  // The OPFS directory exists before the delete.
  const vaultDirs = () =>
    page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      const names: string[] = [];
      for await (const [name] of (root as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries()) names.push(name);
      return names;
    });
  expect(await vaultDirs()).toContain(secondVault);

  // Delete it (with the confirm); its storage and registry entry are gone.
  await openSwitcher(page);
  const beforeDelete = await page.evaluate(() => localStorage.getItem('gumply:browser-vault'));
  await secondRow.getByTestId('vault-switcher-delete').focus();
  await secondRow.getByTestId('vault-switcher-delete').press('Enter');
  await expect(page.getByTestId('vault-switcher-confirm')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('gumply:browser-vault'))).toBe(beforeDelete);
  await page.getByTestId('vault-switcher-delete-confirm').click();
  await expect
    .poll(async () =>
      page.evaluate(
        (id) =>
          (JSON.parse(localStorage.getItem('gumply:browser-vaults') ?? '[]') as Array<{ id: string }>).some(
            (vault) => vault.id === id,
          ),
        secondVault,
      ),
    )
    .toBe(false);
  await expect.poll(vaultDirs).not.toContain(secondVault);
  expect(await page.evaluate(() => localStorage.getItem('gumply:browser-vault') ?? 'default')).toBe(firstVault);

  // Deleting the ACTIVE vault: switch to a fresh one, delete it from itself.
  await openSwitcher(page);
  await page.getByTestId('vault-switcher-new-name').fill('Third vault');
  const thirdNav = page.waitForNavigation({ waitUntil: 'load', timeout: 120_000 });
  await page.getByTestId('vault-switcher-create').click();
  await thirdNav;
  await page.getByTestId('page-tree').waitFor({ state: 'attached', timeout: 120_000 });
  const thirdVault = await page.evaluate(() => localStorage.getItem('gumply:browser-vault') ?? 'default');
  expect(await vaultDirs()).toContain(thirdVault);
  await openSwitcher(page);
  const thirdRow = page.locator(`[data-testid="vault-switcher-row"][data-vault-id="${thirdVault}"]`);
  await thirdRow.getByTestId('vault-switcher-delete').click();
  await page.getByTestId('vault-switcher-delete-confirm').click();
  await page.getByTestId('editor-content').waitFor({ state: 'visible', timeout: 120_000 });
  expect(await page.evaluate(() => localStorage.getItem('gumply:browser-vault') ?? 'default')).toBe(firstVault);
  expect((await vaultDirs())).not.toContain(thirdVault);
  await context.close();
});
