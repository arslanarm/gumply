import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * #mpz44eu4: the desktop vault rail's menus stay inside the window. The add
 * ("create / open vault") menu used to sit centred over the 52 px rail, so a
 * 192 px menu started ~70 px left of the window. It now opens beside the rail,
 * and both it and a vault's right-click menu are clamped to the viewport.
 */

/** Two known vaults, enough for a vault item and the add menu. */
const VAULTS = [
  { path: '/tmp/gumply-a', name: 'Alpha', current: true, status: 'off' },
  { path: '/tmp/gumply-b', name: 'Beta', current: false, status: 'off' },
];

/** Enough vaults to put the last rail item near the bottom of a short window. */
const MANY_VAULTS = Array.from({ length: 8 }, (_, i) => ({
  path: `/tmp/gumply-${i}`,
  name: `Vault ${i + 1}`,
  current: i === 0,
  status: 'off',
}));

/**
 * Pretend to be the desktop shell: `desktop` comes from `/api/health`, and the
 * rail talks to `window.gumplyVaults`.
 */
async function pretendDesktop(page: Page, vaults = VAULTS): Promise<void> {
  await page.addInitScript((entries) => {
    (window as unknown as { gumplyVaults?: unknown }).gumplyVaults = {
      onChanged: () => () => {},
      command: async () => ({ ok: true, result: { vaults: entries } }),
    };
    window.localStorage.setItem('gumply:vault-rail', 'open');
  }, vaults);
  await page.route('**/api/health', (route) =>
    route.fulfill({
      json: { ok: true, name: 'Gumply', version: 'test', vaultPath: '/tmp/gumply-a', desktop: true },
    }),
  );
}

/** Fully inside the window: the mutation (the old centred placement) is negative. */
async function expectOnScreen(page: Page, menu: Locator): Promise<void> {
  const box = (await menu.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
}

for (const width of [920, 1280]) {
  test(`the vault rail add menu stays inside the window at ${width}px`, async ({ page }) => {
    await pretendDesktop(page);
    await page.setViewportSize({ width, height: 720 });
    await page.goto('/');

    await expect(page.getByTestId('vault-rail')).toBeVisible();

    // Create / open vault: beside the rail, never off the left edge.
    await page.getByTestId('vault-rail-add').click();
    const addMenu = page.getByTestId('vault-rail-add-menu');
    await addMenu.waitFor({ state: 'visible' });
    await expectOnScreen(page, addMenu);
    await expect(addMenu.getByTestId('vault-rail-create-dialog')).toBeVisible();
  });
}

test('the vault context menu flips up at the bottom edge', async ({ page }) => {
  await pretendDesktop(page, MANY_VAULTS);
  // Short window so the last vault sits low: the menu would run past the bottom.
  await page.setViewportSize({ width: 1280, height: 360 });
  await page.goto('/');

  const rail = page.getByTestId('vault-rail');
  await expect(rail).toBeVisible();

  // The pointer is near the bottom: the unclamped menu (top = pointer y) overflows.
  await page.getByTestId('vault-rail-item').last().click({ button: 'right' });
  const contextMenu = page.getByTestId('vault-rail-context-menu');
  await contextMenu.waitFor({ state: 'visible' });
  await expectOnScreen(page, contextMenu);
});
