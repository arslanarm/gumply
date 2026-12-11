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

/**
 * Pretend to be the desktop shell: `desktop` comes from `/api/health`, and the
 * rail talks to `window.gumplyVaults`.
 */
async function pretendDesktop(page: Page): Promise<void> {
  await page.addInitScript((vaults) => {
    (window as unknown as { gumplyVaults?: unknown }).gumplyVaults = {
      onChanged: () => () => {},
      command: async () => ({ ok: true, result: { vaults } }),
    };
    window.localStorage.setItem('gumply:vault-rail', 'open');
  }, VAULTS);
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
  test(`the vault rail menus stay inside the window at ${width}px`, async ({ page }) => {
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

    // A vault's context menu: the same clamp at the pointer.
    await addMenu.getByTestId('vault-rail-open-dialog').click();
    await page.getByTestId('vault-rail-item').first().click({ button: 'right' });
    const contextMenu = page.getByTestId('vault-rail-context-menu');
    await contextMenu.waitFor({ state: 'visible' });
    await expectOnScreen(page, contextMenu);
  });
}
