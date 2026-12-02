import fs from 'node:fs/promises';
import path from 'node:path';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';
import { expectPageTitle } from './support/ui';

/**
 * Format v1.5 (D50, plan/image-blocks): the carousel block. A horizontal track
 * of the callout's image lines that shows 3, 2 or 1 image at once depending on
 * the block's own width, moving by one image with arrows and ←/→/Home/End.
 * The images stay ordinary image blocks, so their captions edit as usual.
 */

/** A real 40×30 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAN0lEQVR4nGPQmts/IIhh1OLRoB5NXKPZabQAGS0yRyuJ0WpxtAUy2uYabWWOtqtHexJag7bvBAC2mEN7vU6FZQAAAABJRU5ErkJggg==',
  'base64',
);

function body(count: number): string {
  const images = Array.from({ length: count }, (_, index) => `> ![Shot ${index + 1}](attachments/p${index + 1}.png)`);
  return ['# Notes', '', '> [!carousel] Weekend photos', ...images, '', 'Text after.', ''].join('\n');
}

async function seedImages(count: number): Promise<void> {
  await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
  for (let index = 1; index <= count; index += 1) await fs.writeFile(path.join(E2E_VAULT, `attachments/p${index}.png`), PNG);
}

async function open(page: Page, request: APIRequestContext, count: number): Promise<void> {
  await fs.writeFile(path.join(E2E_VAULT, 'Notes.md'), body(count));
  await seedImages(count);
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Notes');
  await page.goto('/#/Notes');
  await expectPageTitle(page, 'Notes');
}

/** Give the block its own width, so the ResizeObserver has a fixed number to read. */
async function setWidth(page: Page, width: number): Promise<void> {
  await page.addStyleTag({ content: `.image-block-carousel { width: ${width}px !important; }` });
}

/** How many slides currently intersect the track's viewport. */
function visibleSlides(carousel: Locator): Promise<number> {
  return carousel.evaluate((element) => {
    const track = element.querySelector<HTMLElement>('[data-testid="carousel-track"]');
    if (!track) return 0;
    const inner = track.querySelector<HTMLElement>(':scope > [data-node-view-content-react]') ?? track;
    const box = track.getBoundingClientRect();
    return [...inner.children].filter((child) => {
      const slide = child.getBoundingClientRect();
      return slide.width > 0 && slide.right > box.left + 2 && slide.left < box.right - 2;
    }).length;
  });
}

test.describe('image carousel block (format v1.5)', () => {
  test('seven images at 1000 px show three, move by one, and keep their bytes', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 7);
    await setWidth(page, 1000);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    await expect(carousel).toHaveAccessibleName('Weekend photos');
    await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(7);
    await expect.poll(() => visibleSlides(carousel)).toBe(3);

    const status = carousel.getByTestId('carousel-status');
    await expect(status).toHaveText('1–3 / 7');
    await expect(carousel.getByTestId('carousel-previous')).toBeDisabled();
    await expect(carousel.getByTestId('carousel-next')).toBeEnabled();

    await carousel.getByTestId('carousel-next').click();
    await expect(status).toHaveText('2–4 / 7');

    await status.click();
    await page.keyboard.press('ArrowLeft');
    await expect(status).toHaveText('1–3 / 7');
    await page.keyboard.press('Home');
    await expect(status).toHaveText('1–3 / 7');
    await page.keyboard.press('End');
    await expect(status).toHaveText('5–7 / 7');
    await expect(carousel.getByTestId('carousel-next')).toBeDisabled();

    // A far edit leaves the callout lines exactly as written.
    const bodyEl = page.getByTestId('editor-content');
    await bodyEl.getByText('Text after.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' X');
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    const saved = await fs.readFile(path.join(E2E_VAULT, 'Notes.md'), 'utf8');
    for (let index = 1; index <= 7; index += 1) expect(saved).toContain(`> ![Shot ${index}](attachments/p${index}.png)`);
  });

  test('at 400 px one image shows and moves by one', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 7);
    await setWidth(page, 400);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    await expect.poll(() => visibleSlides(carousel)).toBe(1);
    const status = carousel.getByTestId('carousel-status');
    await expect(status).toHaveText('1–1 / 7');

    await carousel.getByTestId('carousel-next').click();
    await expect(status).toHaveText('2–2 / 7');
  });

  test('two images at 1000 px both show, with no buttons or counter', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 2);
    await setWidth(page, 1000);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(2);
    await expect.poll(() => visibleSlides(carousel)).toBe(2);
    await expect(carousel.getByTestId('carousel-previous')).toHaveCount(0);
    await expect(carousel.getByTestId('carousel-next')).toHaveCount(0);
    await expect(carousel.getByTestId('carousel-status')).toHaveCount(0);
  });

  test('the counter is translated (ru)', async ({ page, request, vault }) => {
    void vault;
    await page.addInitScript(() => window.localStorage.setItem('gumply:language', 'ru'));
    await open(page, request, 7);
    await setWidth(page, 1000);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    await expect(carousel.getByTestId('carousel-status')).toHaveText('1–3 из 7');
    await expect(carousel.getByTestId('carousel-previous')).toHaveAttribute('aria-label', 'Предыдущее изображение');
    await expect(carousel.getByTestId('carousel-next')).toHaveAttribute('aria-label', 'Следующее изображение');
  });
});
