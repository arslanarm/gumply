import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Page, Response } from '@playwright/test';
import { test, expect } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #guukhtxx (P1 data loss): a property added right after typing in the body must
 * land. The body autosave is still pending, and the property save used to go out
 * from the page version it had before that save, so it got a 409 and the property
 * vanished from the file and the panel while the header said "Saved".
 */
const read = (name: string) => {
  try {
    return readFileSync(path.join(E2E_VAULT, `${name}.md`), 'utf8');
  } catch {
    return '';
  }
};

/** Count 409s, so a test pins the mechanism, not only the end state. */
const countConflicts = (page: Page) => {
  const conflicts: string[] = [];
  page.on('response', (response: Response) => {
    if (response.status() === 409) conflicts.push(response.url());
  });
  return conflicts;
};

test.describe('properties saved right after body typing', () => {
  test('both properties land in the file and the panel at 150 ms per step', async ({ page }) => {
    const conflicts = countConflicts(page);
    await page.goto('/');
    await page.getByTestId('new-page-button').click();
    await expect(page.getByTestId('page-title-input')).toBeFocused();
    await page.keyboard.type('Race');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Body.');
    // No pause after typing: the body autosave (600 ms debounce) is still pending
    // when the properties are added, which is the race.
    for (const [name, value] of [
      ['status', 'draft'],
      ['rating', '4'],
    ] as const) {
      await page.getByTestId('property-add').click();
      await page.waitForTimeout(150);
      await page.getByTestId('property-add-input').fill(name);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(150);
      await page.keyboard.type(value);
      await page.keyboard.press('Enter');
      await page.waitForTimeout(150);
    }
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    // Saved: in the file.
    await expect.poll(() => read('Race'), { timeout: 5_000 }).toContain('status: draft');
    await expect.poll(() => read('Race'), { timeout: 5_000 }).toMatch(/rating:\s*.?4.?/);
    // And shown in the panel (values live in inputs).
    await expect(page.getByTestId('properties-block')).toContainText('status');
    await expect(page.getByTestId('properties-block')).toContainText('rating');
    await expect(page.getByTestId('property-value-status').locator('input')).toHaveValue('draft');
    await expect(page.getByTestId('property-value-rating').locator('input')).toHaveValue('4');
    // Nothing else was lost: the body text is there and there was no 409.
    await expect(page.getByTestId('editor-content')).toContainText('Body.');
    await expect(page.getByTestId('save-status')).not.toHaveAttribute('data-state', 'conflict');
    expect(conflicts).toEqual([]);
  });

  test('an icon change and a property added at once both land', async ({ page, vault }) => {
    const conflicts = countConflicts(page);
    // The icon PUT has been applied on the server but its answer is slow to
    // reach the app (a slow local answer). The page cannot re-render with the
    // new version, so a property sent in that window used to use the old one.
    await page.route('**/api/pages/**', async (route) => {
      if (route.request().method() !== 'PUT' || !(route.request().postData() ?? '').includes('"icon"')) {
        await route.fallback();
        return;
      }
      const response = await route.fetch();
      await new Promise((resolve) => setTimeout(resolve, 800));
      await route.fulfill({ response });
    });
    const [doc] = await vault.seed([{ title: 'Iconic', content: 'Start' }]);
    await page.goto(`/#/${doc!.id}`);
    await expect(page.getByTestId('editor-content')).toHaveText('Start');
    await page.getByTestId('page-title').hover();
    await page.getByTestId('page-icon-button').click();
    await page.keyboard.type('rocket');
    await expect(page.locator('.emoji-picker-cell.is-active')).toHaveAttribute('data-emoji', '🚀');
    await page.keyboard.press('Enter');
    // Right away, before the (slowed) icon answer re-renders the page.
    await page.getByTestId('property-add').click();
    await page.getByTestId('property-add-input').fill('status');
    await page.keyboard.press('Enter');
    // The empty property lands after the icon's answer; its row takes focus then.
    const status = page.getByTestId('property-value-status').locator('input');
    await expect(status).toBeFocused({ timeout: 5_000 });
    await status.fill('draft');
    await status.press('Enter');
    // The body was not typed in, so the header stays idle; what matters is that
    // nothing conflicted and both writes are on disk.
    await expect(page.getByTestId('save-status')).not.toHaveAttribute('data-state', 'conflict');
    await expect.poll(() => read('Iconic'), { timeout: 5_000 }).toContain('status: draft');
    await expect.poll(() => read('Iconic'), { timeout: 5_000 }).toContain('icon: 🚀');
    await expect(status).toHaveValue('draft');
    expect(conflicts).toEqual([]);
  });
});
