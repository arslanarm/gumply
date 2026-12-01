import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/** A real 40×30 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAN0lEQVR4nGPQmts/IIhh1OLRoB5NXKPZabQAGS0yRyuJ0WpxtAUy2uYabWWOtqtHexJag7bvBAC2mEN7vU6FZQAAAABJRU5ErkJggg==',
  'base64',
);

const BODY = ['# Trip', '', '![Shot one](a.png)', '', '![[b.png]]', '', '![[c.png]]', '', 'After.', ''].join('\n');
const file = () => path.join(E2E_VAULT, 'Trip.md');

async function open(page: Page, request: Parameters<typeof api.listPages>[0]) {
  await fs.writeFile(file(), BODY);
  for (const name of ['a.png', 'b.png', 'c.png']) await fs.writeFile(path.join(E2E_VAULT, name), PNG);
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Trip');
  await page.goto('/#/Trip');
  return page.getByTestId('editor-content');
}

async function turnInto(page: Page, from: ReturnType<Page['locator']>, kind: string) {
  await from.hover();
  await expect(page.getByTestId('block-gutter')).toBeVisible();
  await page.getByTestId('block-handle').click();
  await expect(page.getByTestId('block-menu')).toBeVisible();
  await page.getByTestId(`block-turn-into-${kind}`).click();
  await expect(page.getByTestId('block-menu')).toHaveCount(0);
}

const saved = (page: Page) => expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });

test('Turn into: image blocks → gallery → carousel → images, keeping the image lines', async ({ page, request, vault }) => {
  void vault;
  const body = await open(page, request);
  await expect(body.getByTestId('image-block')).toHaveCount(3);

  await turnInto(page, body.getByTestId('image-block').first(), 'gallery');
  const gallery = body.locator('[data-gumply-image-block="gallery"]');
  await expect(gallery).toBeVisible();
  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(1);
  await expect(body.getByTestId('image-block')).toHaveCount(2);
  await saved(page);
  let text = await fs.readFile(file(), 'utf8');
  expect(text).toContain('> [!gallery]\n> ![Shot one](a.png)');

  await turnInto(page, gallery, 'carousel');
  const carousel = body.getByTestId('image-carousel');
  await expect(carousel).toBeVisible();
  await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(1);
  // The slide renders the image node view again: its caption is visible.
  await expect(carousel.getByTestId('image-caption')).toBeVisible();
  await expect(carousel.getByTestId('image-caption')).toHaveValue('Shot one');
  await saved(page);
  text = await fs.readFile(file(), 'utf8');
  expect(text).toContain('> [!carousel]\n> ![Shot one](a.png)');

  await turnInto(page, carousel, 'images');
  await expect(body.getByTestId('image-block')).toHaveCount(3);
  await saved(page);
  text = await fs.readFile(file(), 'utf8');
  expect(text).not.toContain('> [!carousel]');
  expect(text).toContain('![Shot one](a.png)');

  await page.reload();
  await expect(body.getByTestId('image-block')).toHaveCount(3);
});
