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

const LINES = ['![Shot one](a.png)', '![[b.png|300x200]]', '![A caption|400](attachments/c.png "A title")'];
const BODY = ['# Trip', '', '> [!gallery] Trip photos', ...LINES.map((line) => `> ${line}`), '', 'After.', ''].join('\n');
const file = () => path.join(E2E_VAULT, 'Trip.md');

async function open(page: Page, request: Parameters<typeof api.listPages>[0]) {
  await fs.writeFile(file(), BODY);
  for (const name of ['a.png', 'b.png']) await fs.writeFile(path.join(E2E_VAULT, name), PNG);
  await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
  await fs.writeFile(path.join(E2E_VAULT, 'attachments/c.png'), PNG);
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
const withMarker = (marker: string) => [marker, ...LINES.map((line) => `> ${line}`)].join('\n');

test('Turn into: gallery → carousel → images, keeping each image line byte for byte', async ({ page, request, vault }) => {
  void vault;
  const body = await open(page, request);
  const gallery = body.locator('[data-gumply-image-block="gallery"]');
  await expect(gallery).toBeVisible();
  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(3);

  await turnInto(page, gallery, 'carousel');
  const carousel = body.getByTestId('image-carousel');
  await expect(carousel).toBeVisible();
  await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(3);
  // The slide renders the image node view again: its caption is visible.
  await expect(carousel.getByTestId('image-caption').first()).toBeVisible();
  await expect(carousel.getByTestId('image-caption').first()).toHaveValue('Shot one');
  await saved(page);
  let text = await fs.readFile(file(), 'utf8');
  expect(text).toContain(withMarker('> [!carousel] Trip photos'));

  await turnInto(page, carousel, 'images');
  await expect(body.getByTestId('image-block')).toHaveCount(3);
  await saved(page);
  text = await fs.readFile(file(), 'utf8');
  expect(text).not.toContain('> [!carousel]');
  expect(text).toContain(LINES.join('\n\n'));

  await page.reload();
  await expect(body.getByTestId('image-block')).toHaveCount(3);
});
