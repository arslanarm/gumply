import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';
import { expectPageTitle } from './support/ui';

/**
 * #s9mjxvfz: `/gallery` and `/carousel` inside a column must stay inside that
 * column. They used to replace the whole top-level row.
 */

const ROW = [
  ':::: {.columns}',
  '::: {.column}',
  'Left stays.',
  ':::',
  '::: {.column}',
  'Right stays.',
  ':::',
  '::::',
].join('\n');

const saved = (page: import('@playwright/test').Page) =>
  expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });

test('a gallery typed in a column stays in that column, across a reload', async ({ page, vault }) => {
  await vault.seed([{ title: 'Cols', content: ROW }]);
  await page.goto('/#/Cols');
  await expectPageTitle(page, 'Cols');
  const columns = page.getByTestId('columns');
  await expect(columns).toBeVisible();
  const second = page.getByTestId('column').nth(1);
  await expect(second).toContainText('Right stays.');

  await second.getByText('Right stays.', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/gallery');
  await expect(page.getByTestId('slash-menu')).toBeVisible();
  await page.getByTestId('slash-menu-item-gallery').click();

  await expect(second.locator('[data-gumply-image-block="gallery"]')).toBeVisible();
  await expect(page.getByTestId('column').first()).toContainText('Left stays.');

  // Edit inside the same column after the insert: the new paragraph below the gallery.
  const box = await second.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + 20, box!.y + box!.height - 8);
  await page.keyboard.type('After.');
  await saved(page);

  const text = await fs.readFile(path.join(E2E_VAULT, 'Cols.md'), 'utf8');
  expect(text).toContain(':::: {.columns}');
  expect(text).toContain('::: {.column}');
  expect(text).toContain('> [!gallery]');
  expect(text.indexOf('> [!gallery]')).toBeGreaterThan(text.indexOf('Right stays.'));
  expect(text).toContain('After.');
  expect(text.indexOf('After.')).toBeGreaterThan(text.indexOf('> [!gallery]'));
  expect(text).toContain('Left stays.');

  await page.reload();
  await expectPageTitle(page, 'Cols');
  await expect(page.getByTestId('columns')).toBeVisible();
  await expect(page.getByTestId('column')).toHaveCount(2);
  await expect(page.getByTestId('column').first()).toContainText('Left stays.');
  await expect(page.getByTestId('column').nth(1).locator('[data-gumply-image-block="gallery"]')).toBeVisible();
  await expect(page.getByTestId('column').nth(1)).toContainText('After.');
});

test('a gallery typed in a list goes after the list and reads back as a gallery', async ({ page, vault }) => {
  await vault.seed([{ title: 'Listy', content: '- one\n- two\n\nTail.' }]);
  await page.goto('/#/Listy');
  await expectPageTitle(page, 'Listy');
  await page.getByText('two', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/gallery');
  await expect(page.getByTestId('slash-menu')).toBeVisible();
  await page.getByTestId('slash-menu-item-gallery').click();
  await expect(page.locator('[data-gumply-image-block="gallery"]')).toHaveCount(1);
  await saved(page);

  const text = await fs.readFile(path.join(E2E_VAULT, 'Listy.md'), 'utf8');
  expect(text).toContain('- one');
  expect(text).toContain('- two');
  expect(text.indexOf('> [!gallery]')).toBeGreaterThan(text.indexOf('- two'));

  await page.reload();
  await expectPageTitle(page, 'Listy');
  // It must still be a gallery (not a plain callout nested in the list).
  await expect(page.locator('[data-gumply-image-block="gallery"]')).toHaveCount(1);
  await expect(page.getByText('one', { exact: true })).toBeVisible();
  await expect(page.getByText('two', { exact: true })).toBeVisible();
  await expect(page.getByText('Tail.', { exact: true })).toBeVisible();
});
