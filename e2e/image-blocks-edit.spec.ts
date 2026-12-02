import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * Format v1.5 (D50, plan/image-blocks): editing a gallery block from its own
 * UI — the slash entry, Add images, reorder and remove (which dissolves the
 * empty block back to a paragraph). The callout's image lines are the bytes.
 */

/** A real 40×30 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAN0lEQVR4nGPQmts/IIhh1OLRoB5NXKPZabQAGS0yRyuJ0WpxtAUy2uYabWWOtqtHexJag7bvBAC2mEN7vU6FZQAAAABJRU5ErkJggg==',
  'base64',
);

const file = (title = 'Edit ops') => path.join(E2E_VAULT, `${title}.md`);
const saved = (page: import('@playwright/test').Page) =>
  expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });

test('the slash entry, Add images, reorder and remove', async ({ page, vault }) => {
  await vault.seed([{ title: 'Edit ops', content: 'Start' }]);
  await page.goto('/#/Edit%20ops');
  const body = page.getByTestId('editor-content');
  await expect(body).toContainText('Start');

  await body.getByText('Start', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/gallery');
  await expect(page.getByTestId('slash-menu')).toBeVisible();
  await page.getByTestId('slash-menu-item-gallery').click();

  const gallery = body.locator('[data-gumply-image-block="gallery"]');
  await expect(gallery).toBeVisible();
  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(0);
  await expect(gallery.getByTestId('gallery-add-input')).toBeAttached();

  // Add two images through the block's own picker.
  await gallery.getByTestId('gallery-add-input').setInputFiles([
    { name: 'first.png', mimeType: 'image/png', buffer: PNG },
    { name: 'second.png', mimeType: 'image/png', buffer: PNG },
  ]);
  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(2, { timeout: 15_000 });
  await saved(page);
  let text = await fs.readFile(file(), 'utf8');
  const images = (value: string) => value.split('\n').filter((line) => line.startsWith('> !'));
  expect(text).toContain('> [!gallery]');
  expect(images(text)).toEqual(['> ![first](attachments/first.png)', '> ![second](attachments/second.png)']);

  // Move the second image earlier.
  const second = gallery.getByTestId('gallery-block-tile').nth(1);
  await second.hover();
  await second.getByTestId('gallery-move-earlier').click();
  await saved(page);
  text = await fs.readFile(file(), 'utf8');
  expect(images(text)).toEqual(['> ![second](attachments/second.png)', '> ![first](attachments/first.png)']);

  // Removing the last image leaves the block empty; it is not dissolved.
  for (const tile of [gallery.getByTestId('gallery-block-tile').first(), gallery.getByTestId('gallery-block-tile').first()]) {
    await tile.hover();
    await tile.getByTestId('gallery-remove').click();
  }
  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(0);
  await saved(page);
  text = await fs.readFile(file(), 'utf8');
  expect(text).toContain('> [!gallery]');
  expect(text.split('\n').filter((line) => line.startsWith('> !'))).toEqual([]);
});

test('removing every image keeps the block and its label', async ({ page, vault }) => {
  await fs.writeFile(path.join(E2E_VAULT, 'a.png'), PNG);
  await vault.seed([{ title: 'Labelled', content: '> [!gallery] Keep me\n> ![[a.png]]' }]);
  await page.goto('/#/Labelled');
  const body = page.getByTestId('editor-content');
  const gallery = body.locator('[data-gumply-image-block="gallery"]');
  await expect(gallery).toBeVisible();
  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(1);
  const tile = gallery.getByTestId('gallery-block-tile').first();
  await tile.hover();
  await tile.getByTestId('gallery-remove').click();
  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(0);
  await saved(page);
  expect(await fs.readFile(file('Labelled'), 'utf8')).toContain('> [!gallery] Keep me');
});

test('the /carousel entry adds and removes slides in its block', async ({ page, vault }) => {
  await vault.seed([{ title: 'Carousel edit', content: 'Start' }]);
  await page.goto('/#/Carousel%20edit');
  const body = page.getByTestId('editor-content');
  await body.getByText('Start', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/carousel');
  await page.getByTestId('slash-menu-item-carousel').click();

  const carousel = body.getByTestId('image-carousel');
  await expect(carousel).toBeVisible();
  // An empty (or full) carousel has no counter.
  await expect(carousel.getByTestId('carousel-status')).toHaveCount(0);

  await carousel.getByTestId('carousel-add-input').setInputFiles({ name: 'slide.png', mimeType: 'image/png', buffer: PNG });
  await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(1, { timeout: 15_000 });
  await expect(carousel.getByTestId('carousel-status')).toHaveCount(0);
  await saved(page);
  let text = await fs.readFile(file('Carousel edit'), 'utf8');
  expect(text).toContain('> [!carousel]\n> ![slide](attachments/slide.png)');

  await carousel.getByTestId('carousel-remove').click();
  await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(0);
  await saved(page);
  text = await fs.readFile(file('Carousel edit'), 'utf8');
  expect(text).toContain('> [!carousel]');
  expect(text.split('\n').filter((line) => line.startsWith('> !'))).toEqual([]);
});
