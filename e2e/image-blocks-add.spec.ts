import fs from 'node:fs/promises';
import path from 'node:path';
import { api, expect, test } from './fixtures';
import { API_URL, E2E_VAULT } from './support/env';
import { expectPageTitle } from './support/ui';

/**
 * #earjyuex: a gallery/carousel adds images from the vault by reference (one
 * undo step, no copy), and takes an image file dropped onto it.
 */

/** A real 40×30 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAN0lEQVR4nGPQmts/IIhh1OLRoB5NXKPZabQAGS0yRyuJ0WpxtAUy2uYabWWOtqtHexJag7bvBAC2mEN7vU6FZQAAAABJRU5ErkJggg==',
  'base64',
);

const saved = (page: import('@playwright/test').Page) =>
  expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 15_000 });

test('the Add chooser appends two vault images by reference', async ({ page, request, vault }) => {
  void vault;
  await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
  await fs.writeFile(path.join(E2E_VAULT, 'attachments/one.png'), PNG);
  await fs.writeFile(path.join(E2E_VAULT, 'attachments/two.png'), PNG);
  await fs.writeFile(path.join(E2E_VAULT, 'Add ops.md'), '> [!gallery] Wall\n');
  const images = async () =>
    ((await (await request.get(`${API_URL}/api/files/images`)).json()) as Array<{ path: string }>).map((image) => image.path);
  await expect.poll(images).toEqual(expect.arrayContaining(['attachments/one.png', 'attachments/two.png']));
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Add ops');
  await page.goto('/#/Add%20ops');
  await expectPageTitle(page, 'Add ops');

  const gallery = page.getByTestId('image-gallery');
  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(0);
  await gallery.getByTestId('gallery-add').click();
  const picker = page.getByTestId('image-block-picker');
  await expect(picker).toBeVisible();
  await picker.getByTestId('image-block-vault-attachments/one.png').click();
  await picker.getByTestId('image-block-vault-attachments/two.png').click();
  await picker.getByTestId('image-block-add-selected').click();

  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(2);
  await saved(page);
  const text = await fs.readFile(path.join(E2E_VAULT, 'Add ops.md'), 'utf8');
  const lines = text.split('\n').filter((line) => line.startsWith('> !['));
  expect(new Set(lines)).toEqual(new Set(['> ![one](attachments/one.png)', '> ![two](attachments/two.png)']));
  // By reference: the files are not copied or renamed.
  await fs.access(path.join(E2E_VAULT, 'attachments/one.png'));
  await fs.access(path.join(E2E_VAULT, 'attachments/two.png'));
});

test('dropping an image file onto a carousel uploads and appends it', async ({ page, vault }) => {
  await vault.seed([{ title: 'Drop ops', content: '> [!carousel] Strip\n' }]);
  await page.goto('/#/Drop%20ops');
  await expectPageTitle(page, 'Drop ops');
  const carousel = page.getByTestId('image-carousel');
  await expect(carousel).toBeVisible();
  await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(0);

  await carousel.evaluate((element, base64) => {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'drop.png', { type: 'image/png' }));
    element.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }));
    element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
  }, PNG.toString('base64'));

  await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(1, { timeout: 15_000 });
  await expect(carousel.getByTestId('carousel-status')).toHaveText('Image 1 of 1');
  await saved(page);
  const text = await fs.readFile(path.join(E2E_VAULT, 'Drop ops.md'), 'utf8');
  expect(text).toContain('> ![drop](attachments/drop.png)');
});

test('the carousel Add chooser appends a vault image by reference', async ({ page, request, vault }) => {
  void vault;
  await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
  await fs.writeFile(path.join(E2E_VAULT, 'attachments/car.png'), PNG);
  await fs.writeFile(path.join(E2E_VAULT, 'Carousel add.md'), '> [!carousel] Strip\n');
  const images = async () =>
    ((await (await request.get(`${API_URL}/api/files/images`)).json()) as Array<{ path: string }>).map((image) => image.path);
  await expect.poll(images).toContain('attachments/car.png');
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Carousel add');
  await page.goto('/#/Carousel%20add');
  await expectPageTitle(page, 'Carousel add');
  const carousel = page.getByTestId('image-carousel');
  await expect(carousel).toBeVisible();
  await carousel.getByTestId('carousel-add').click();
  const picker = page.getByTestId('image-block-picker');
  await expect(picker).toBeVisible();
  await picker.getByTestId('image-block-vault-attachments/car.png').click();
  await picker.getByTestId('image-block-add-selected').click();
  await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(1);
  await expect(carousel.getByTestId('carousel-status')).toHaveText('Image 1 of 1');
  await saved(page);
  expect(await fs.readFile(path.join(E2E_VAULT, 'Carousel add.md'), 'utf8')).toContain('![car](attachments/car.png)');
});

test('a vault image whose name has brackets still reads back as a gallery', async ({ page, request, vault }) => {
  void vault;
  await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
  await fs.writeFile(path.join(E2E_VAULT, 'attachments/a [x].png'), PNG);
  await fs.writeFile(path.join(E2E_VAULT, 'Bracket.md'), '> [!gallery] Bracket\n');
  const images = async () =>
    ((await (await request.get(`${API_URL}/api/files/images`)).json()) as Array<{ path: string }>).map((image) => image.path);
  await expect.poll(images).toContain('attachments/a [x].png');
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Bracket');
  await page.goto('/#/Bracket');
  await expectPageTitle(page, 'Bracket');
  const gallery = page.getByTestId('image-gallery');
  await gallery.getByTestId('gallery-add').click();
  const picker = page.getByTestId('image-block-picker');
  await picker.getByTestId('image-block-vault-attachments/a [x].png').click();
  await picker.getByTestId('image-block-add-selected').click();
  await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(1);
  await saved(page);
  expect(await fs.readFile(path.join(E2E_VAULT, 'Bracket.md'), 'utf8')).toContain('\\[x\\]');

  await page.reload();
  await expectPageTitle(page, 'Bracket');
  await expect(page.locator('[data-gumply-image-block="gallery"]')).toHaveCount(1);
  await expect(page.getByTestId('gallery-block-tile')).toHaveCount(1);
});
