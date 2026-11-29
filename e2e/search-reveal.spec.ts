import { api, expect, test } from './fixtures';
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
 * #rfg9y92w: opening a body match from Ctrl+K scrolls to the phrase, marks it
 * briefly (a decoration, never a doc change) and leaves the file untouched.
 */
test.describe('Ctrl+K body match reveal', () => {
  test('a long page opens at the phrase, marked and in view, without dirtying it', async ({
    page,
    vault,
    request,
  }) => {
    const blocks = Array.from({ length: 2000 }, (_, index) => `Block ${index} has ordinary text.`);
    const content = `${blocks.join('\n\n')}\n\nThe hidden lantern phrase sits near the end.`;
    const [target] = await vault.seed([{ title: 'Long scroll', content }]);
    const before = await api.getPage(request, target!.id);

    await page.goto('/');
    await openSwitcher(page);
    await page.keyboard.type('hidden lantern');

    const row = page.getByTestId(`search-result-${target!.id}`);
    await expect(row).toBeVisible();
    await expect(row.locator('mark').first()).toHaveText('hidden lantern');

    await page.keyboard.press('Enter');
    await expect(page.getByTestId('quick-switcher')).toHaveCount(0);
    await expectPageTitle(page, 'Long scroll');
    await expect(page.getByTestId('editor-content')).toBeVisible();

    // The phrase's decoration is present and scrolled into view.
    const reveal = page.getByTestId('search-reveal');
    await expect(reveal).toBeVisible();
    await expect(reveal).toHaveText('hidden lantern');
    await expect(reveal).toBeInViewport();

    // Opening is not an edit: the file (and its version) is exactly as seeded.
    await page.waitForTimeout(800);
    const after = await api.getPage(request, target!.id);
    expect(after.content).toBe(before.content);
    expect(after.updated).toBe(before.updated);
  });

  test('a title-only match still opens at the top, with no reveal highlight', async ({ page, vault }) => {
    const [target] = await vault.seed([
      { title: 'Lantern guide', content: 'Nothing about the phrase in the body.' },
    ]);

    await page.goto('/');
    await openSwitcher(page);
    await page.keyboard.type('lantern');
    await expect(page.getByTestId(`search-result-${target!.id}`)).toBeVisible();
    await page.keyboard.press('Enter');

    await expectPageTitle(page, 'Lantern guide');
    await expect(page.getByTestId('editor-content')).toBeVisible();
    await expect(page.getByTestId('search-reveal')).toHaveCount(0);
  });
});
