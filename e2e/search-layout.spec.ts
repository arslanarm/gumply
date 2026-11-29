import { expect, test } from './fixtures';
import { expectPageTitle } from './support/ui';

/** Cmd on macOS, Ctrl elsewhere — the app accepts both. */
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

async function openSwitcher(page: import('@playwright/test').Page) {
  await expect(page.getByTestId('sidebar')).toBeVisible();
  await page.keyboard.press(`${MOD}+k`);
  await expect(page.getByTestId('quick-switcher')).toBeVisible();
  await expect(page.getByTestId('quick-switcher-input')).toBeFocused();
}

/**
 * #ekrg6ns6: a query typed with the wrong keyboard layout is tried again
 * through the other layout, but only when the typed query found nothing.
 */
test.describe('Ctrl+K keyboard layout fallback', () => {
  test('typing ыщгз finds the page Soup and says which query it used', async ({ page, vault }) => {
    await vault.seed([{ title: 'Soup', content: 'Warm soup.' }]);

    await page.goto('/');
    await openSwitcher(page);
    await page.keyboard.type('ыщгз');

    await expect(page.getByTestId('search-layout-hint')).toHaveText(
      'Showing results for “soup” (other keyboard layout)',
    );
    const row = page.getByTestId('search-result-Soup');
    await expect(row).toBeVisible();

    await page.keyboard.press('Enter');
    await expect(page.getByTestId('quick-switcher')).toHaveCount(0);
    await expectPageTitle(page, 'Soup');
  });

  test('a body-only hit from the guess is revealed at the mapped phrase', async ({ page, vault }) => {
    await vault.seed([{ title: 'Lunch', content: 'A warm soup for the winter.' }]);

    await page.goto('/');
    await openSwitcher(page);
    await page.keyboard.type('ыщгз');
    await expect(page.getByTestId('search-layout-hint')).toBeVisible();
    await expect(page.getByTestId('search-result-Lunch')).toBeVisible();

    await page.keyboard.press('Enter');
    await expect(page.getByTestId('quick-switcher')).toHaveCount(0);
    await expectPageTitle(page, 'Lunch');
    // #rfg9y92w: the reveal must search the guess ("soup"), not the typed keys.
    await expect(page.getByTestId('search-reveal')).toHaveText('soup');
  });

  test('a query that already has results is never remapped', async ({ page, vault }) => {
    await vault.seed([{ title: 'Soup', content: 'Warm soup.' }]);

    await page.goto('/');
    await openSwitcher(page);
    await page.keyboard.type('soup');

    await expect(page.getByTestId('search-result-Soup')).toBeVisible();
    await expect(page.getByTestId('search-layout-hint')).toHaveCount(0);
  });
});
