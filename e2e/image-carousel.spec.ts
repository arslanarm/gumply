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
 * The images stay ordinary image blocks, so their captions edit as usual, and
 * the footer's Move/Remove act on the slide the user last pressed.
 */

/** A real 40×30 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAN0lEQVR4nGPQmts/IIhh1OLRoB5NXKPZabQAGS0yRyuJ0WpxtAUy2uYabWWOtqtHexJag7bvBAC2mEN7vU6FZQAAAABJRU5ErkJggg==',
  'base64',
);

function images(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `> ![Shot ${index + 1}](attachments/p${index + 1}.png)`);
}

function body(count: number): string {
  return ['# Notes', '', '> [!carousel] Weekend photos', ...images(count), '', 'Text after.', ''].join('\n');
}

function columnBody(count: number): string {
  return [
    '# Notes',
    '',
    ':::: {.columns}',
    '::: {.column}',
    'Left stays.',
    ':::',
    '::: {.column}',
    '> [!carousel] Weekend photos',
    ...images(count),
    ':::',
    '::::',
    '',
  ].join('\n');
}

async function seedImages(count: number): Promise<void> {
  await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
  for (let index = 1; index <= count; index += 1) await fs.writeFile(path.join(E2E_VAULT, `attachments/p${index}.png`), PNG);
}

async function open(page: Page, request: APIRequestContext, content: string, count: number): Promise<void> {
  await fs.writeFile(path.join(E2E_VAULT, 'Notes.md'), content);
  await seedImages(count);
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Notes');
  await page.goto('/#/Notes');
  await expectPageTitle(page, 'Notes');
}

/** Give the block (or another element) its own width for a fixed measurement. */
async function setWidth(page: Page, selector: string, width: number): Promise<void> {
  await page.addStyleTag({ content: `${selector} { width: ${width}px !important; }` });
}

/** How many slides currently intersect the track's viewport (a peek counts). */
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

/** How many slides fit inside the track (a peeking next tile does not count). */
function fittingSlides(carousel: Locator): Promise<number> {
  return carousel.evaluate((element) => {
    const track = element.querySelector<HTMLElement>('[data-testid="carousel-track"]');
    if (!track) return 0;
    const inner = track.querySelector<HTMLElement>(':scope > [data-node-view-content-react]') ?? track;
    const box = track.getBoundingClientRect();
    return [...inner.children].filter((child) => {
      const slide = child.getBoundingClientRect();
      return slide.width > 0 && slide.left >= box.left - 2 && slide.right <= box.right + 2;
    }).length;
  });
}

/** Whether a peeking neighbour's picture actually reaches the visible strip at that edge. */
function peekImageInStrip(carousel: Locator, side: 'left' | 'right'): Promise<boolean> {
  return carousel.evaluate((element, edge) => {
    const track = element.querySelector<HTMLElement>('[data-testid="carousel-track"]');
    if (!track) return false;
    const inner = track.querySelector<HTMLElement>(':scope > [data-node-view-content-react]') ?? track;
    const box = track.getBoundingClientRect();
    const strip = box.width * 0.2;
    const from = edge === 'left' ? box.left : box.right - strip;
    const to = edge === 'left' ? box.left + strip : box.right;
    return [...inner.children].some((child) => {
      if (child.querySelector('[data-carousel-current="true"]')) return false;
      const image = child.querySelector('img');
      if (!image) return false;
      const rect = image.getBoundingClientRect();
      return rect.width > 0 && rect.right > from + 2 && rect.left < to - 2;
    });
  }, side);
}

/** The block's height and the counter's left edge: selecting must not move either. */
function layout(carousel: Locator): Promise<{ height: number; counterLeft: number | null }> {
  return carousel.evaluate((element) => {
    const counter = element.querySelector<HTMLElement>('[data-testid="carousel-status"]');
    return {
      height: Math.round(element.getBoundingClientRect().height * 100) / 100,
      counterLeft: counter ? Math.round(counter.getBoundingClientRect().left * 100) / 100 : null,
    };
  });
}

/** How much of the next slide shows past the right edge of the track, as a share of the track. */
function peekShare(carousel: Locator): Promise<number> {
  return carousel.evaluate((element) => {
    const track = element.querySelector<HTMLElement>('[data-testid="carousel-track"]');
    if (!track) return 0;
    const inner = track.querySelector<HTMLElement>(':scope > [data-node-view-content-react]') ?? track;
    const box = track.getBoundingClientRect();
    const next = [...inner.children].find((child) => child.getBoundingClientRect().right > box.right + 2);
    if (!next) return 0;
    return Math.max(0, (box.right - next.getBoundingClientRect().left) / box.width);
  });
}

async function savedFile(): Promise<string> {
  return fs.readFile(path.join(E2E_VAULT, 'Notes.md'), 'utf8');
}

test.describe('image carousel block (format v1.5)', () => {
  test('at the default editor width three images show with no grey slot frame', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(7), 7);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    // The default editor column is ~660 px wide: three images share the row.
    await expect.poll(() => visibleSlides(carousel)).toBe(3);
    await expect(carousel.getByTestId('carousel-status')).toHaveText('1–3 / 7');

    // The image itself is the tile: the slot behind it paints nothing.
    const slot = carousel.getByTestId('image-block').first();
    await expect(slot).toBeVisible();
    const background = await slot.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(background).toBe('rgba(0, 0, 0, 0)');
    // Captions still sit under each image.
    await expect(slot.getByTestId('image-caption')).toHaveValue('Shot 1');

    // Selecting shows the move/remove group without moving anything.
    const before = await layout(carousel);
    await slot.getByTestId('image-block-img').click();
    expect(await layout(carousel)).toEqual(before);
    await expect(carousel.getByTestId('carousel-move-earlier')).toBeVisible();

    // Selecting the block outlines only the current image, tightly, not the
    // empty slot nor every child image a NodeSelection marks selected.
    await expect(carousel.locator('[data-carousel-current="true"]')).toHaveCount(1);
    const currentOutline = await carousel
      .locator('[data-carousel-current="true"] img')
      .evaluate((element) => getComputedStyle(element).outlineStyle);
    expect(currentOutline).toBe('solid');
    const outlined = await carousel
      .locator('[data-testid="image-block"] img')
      .evaluateAll((images) => images.filter((image) => getComputedStyle(image).outlineStyle !== 'none').length);
    expect(outlined).toBe(1);
  });

  test('seven images at 1000 px show three, move by one, and keep their bytes', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(7), 7);
    await setWidth(page, '.image-block-carousel', 1000);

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
    await page.keyboard.press('Home');
    await expect(status).toHaveText('1–3 / 7');
    await page.keyboard.press('End');
    await expect(status).toHaveText('5–7 / 7');
    await page.keyboard.press('ArrowLeft');
    await expect(status).toHaveText('4–6 / 7');
    await page.keyboard.press('ArrowRight');
    await expect(status).toHaveText('5–7 / 7');
    await expect(carousel.getByTestId('carousel-next')).toBeDisabled();

    // A far edit leaves the callout lines exactly as written.
    const bodyEl = page.getByTestId('editor-content');
    await bodyEl.getByText('Text after.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' X');
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    const saved = await savedFile();
    for (let index = 1; index <= 7; index += 1) expect(saved).toContain(`> ![Shot ${index}](attachments/p${index}.png)`);
  });

  test('at 400 px one image fits, the next peeks, and the footer keeps the arrows and counter', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(7), 7);
    await setWidth(page, '.image-block-carousel', 400);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    await expect.poll(() => fittingSlides(carousel)).toBe(1);
    // #ayhbwc8m: the next tile is partly visible, about a fifth of the width.
    await expect(carousel).toHaveAttribute('data-carousel-peek', 'true');
    await expect.poll(() => visibleSlides(carousel)).toBe(2);
    await expect.poll(() => peekShare(carousel)).toBeGreaterThan(0.15);
    await expect.poll(() => peekShare(carousel)).toBeLessThan(0.22);

    const status = carousel.getByTestId('carousel-status');
    await expect(status).toHaveText('1 / 7');
    // The arrows sit in the footer (not only over the image, and not only on hover).
    const previous = carousel.getByTestId('carousel-previous');
    await expect(previous).toBeVisible();
    await expect(carousel.getByTestId('carousel-next')).toBeVisible();
    await expect(previous.locator('xpath=..')).toHaveClass(/carousel-nav/);

    await carousel.getByTestId('carousel-next').click();
    await expect(status).toHaveText('2 / 7');
  });

  test('two images at 1000 px both show, with no buttons or counter', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(2), 2);
    await setWidth(page, '.image-block-carousel', 1000);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(2);
    await expect.poll(() => visibleSlides(carousel)).toBe(2);
    await expect(carousel.getByTestId('carousel-previous')).toHaveCount(0);
    await expect(carousel.getByTestId('carousel-next')).toHaveCount(0);
    await expect(carousel.getByTestId('carousel-status')).toHaveCount(0);
  });

  test('the footer Remove targets the pressed slide', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(7), 7);
    await setWidth(page, '.image-block-carousel', 1000);

    const carousel = page.getByTestId('image-carousel');
    await expect.poll(() => visibleSlides(carousel)).toBe(3);
    const imagesEls = carousel.getByTestId('image-block-img');

    // The third visible slide becomes current (outlined) and is removed.
    await imagesEls.nth(2).click();
    const current = carousel.locator('[data-carousel-current="true"]');
    await expect(current).toHaveCount(1);
    await expect(current.getByTestId('image-caption')).toHaveValue('Shot 3');
    await expect(carousel.getByTestId('carousel-remove')).toHaveAttribute('aria-label', 'Remove image 3');
    await carousel.getByTestId('carousel-remove').click();
    await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(6);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    let saved = await savedFile();
    expect(saved).not.toContain('attachments/p3.png');
    expect(saved).toContain('attachments/p2.png');
    expect(saved).toContain('attachments/p4.png');

    // Then the second visible slide.
    await imagesEls.nth(1).click();
    await expect(current.getByTestId('image-caption')).toHaveValue('Shot 2');
    await carousel.getByTestId('carousel-remove').click();
    await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(5);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    saved = await savedFile();
    expect(saved).not.toContain('attachments/p2.png');
    expect(saved).not.toContain('attachments/p3.png');
    expect(saved).toContain('attachments/p1.png');
    expect(saved).toContain('attachments/p4.png');
  });

  test('with two images, Remove can target the second one', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(2), 2);
    await setWidth(page, '.image-block-carousel', 1000);

    const carousel = page.getByTestId('image-carousel');
    await carousel.getByTestId('image-block-img').nth(1).click();
    await expect(carousel.locator('[data-carousel-current="true"]').getByTestId('image-caption')).toHaveValue('Shot 2');
    await carousel.getByTestId('carousel-remove').click();
    await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(1);
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    const saved = await savedFile();
    expect(saved).not.toContain('attachments/p2.png');
    expect(saved).toContain('attachments/p1.png');
  });

  test('Move later puts image 3 at position 4 and the current follows it', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(7), 7);
    await setWidth(page, '.image-block-carousel', 1000);

    const carousel = page.getByTestId('image-carousel');
    await carousel.getByTestId('image-block-img').nth(2).click();
    const current = carousel.locator('[data-carousel-current="true"]');
    await expect(current.getByTestId('image-caption')).toHaveValue('Shot 3');
    await expect(carousel.getByTestId('carousel-move-later')).toHaveAttribute('aria-label', 'Move image 3 later');

    await carousel.getByTestId('carousel-move-later').click();
    // The current image follows the moved one and stays in view: it is now
    // image 4 and carries the current marker.
    await expect(current).toHaveCount(1);
    await expect(current.getByTestId('image-caption')).toHaveValue('Shot 3');
    await expect(carousel.getByTestId('image-block').nth(3)).toHaveAttribute('data-carousel-current', 'true');
    await expect(carousel.getByTestId('carousel-status')).toHaveText('2–4 / 7');
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });

    const saved = await savedFile();
    expect(saved.indexOf('attachments/p4.png')).toBeLessThan(saved.indexOf('attachments/p3.png'));
    expect(saved).toContain('> ![Shot 4](attachments/p4.png)\n> ![Shot 3](attachments/p3.png)');
  });

  test('inside a column the column width decides: two show', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, columnBody(7), 7);
    await setWidth(page, '[data-testid="columns"]', 1000);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    await expect.poll(() => visibleSlides(carousel)).toBe(2);
    await expect(carousel.getByTestId('carousel-status')).toHaveText('1–2 / 7');
  });

  test('a 3-image carousel in a narrow column at the desktop default size shows its next tile and counter', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, columnBody(3), 3);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    // The desktop default window leaves each column under 440 px: one tile fits.
    await expect.poll(() => fittingSlides(carousel)).toBe(1);
    await expect(carousel).toHaveAttribute('data-carousel-peek', 'true');
    // The next image peeks in from the right, so the block reads as a carousel.
    await expect.poll(() => visibleSlides(carousel)).toBe(2);
    await expect.poll(() => peekShare(carousel)).toBeGreaterThan(0.15);
    await expect.poll(() => peekShare(carousel)).toBeLessThan(0.22);
    await expect.poll(() => peekImageInStrip(carousel, 'right')).toBe(true);
    // The counter and both arrows stay visible, not only on hover.
    await expect(carousel.getByTestId('carousel-status')).toHaveText('1 / 3');
    await expect(carousel.getByTestId('carousel-previous')).toBeVisible();
    await expect(carousel.getByTestId('carousel-next')).toBeVisible();

    await carousel.getByTestId('carousel-next').click();
    await expect(carousel.getByTestId('carousel-status')).toHaveText('2 / 3');
    await carousel.getByTestId('carousel-next').click();
    await expect(carousel.getByTestId('carousel-status')).toHaveText('3 / 3');
    // At the end the previous tile peeks from the left, showing its picture
    // (right-aligned), not the empty side of the tile.
    await expect.poll(() => peekImageInStrip(carousel, 'left')).toBe(true);
    await expect(carousel.getByTestId('carousel-next')).toBeDisabled();

    // #ayhbwc8m review: the move/remove pair (same ‹ › glyphs) is hidden while
    // unselected but keeps its space, so the footer reads "‹ 3 / 3 ›" and
    // selecting does not shift the counter.
    const before = await layout(carousel);
    await expect(carousel.getByTestId('carousel-move-earlier')).toBeHidden();
    await carousel.locator('[data-carousel-current="true"] img').click();
    await expect(carousel.getByTestId('carousel-move-earlier')).toBeVisible();
    await expect(carousel.getByTestId('carousel-move-later')).toBeVisible();
    await expect(carousel.getByTestId('carousel-remove')).toBeVisible();
    expect(await layout(carousel)).toEqual(before);
  });

  test('resizing from three to one re-syncs the counter and the track', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(7), 7);
    await setWidth(page, '.image-block-carousel', 1000);

    const carousel = page.getByTestId('image-carousel');
    const status = carousel.getByTestId('carousel-status');
    await carousel.getByTestId('carousel-next').click();
    await carousel.getByTestId('carousel-next').click();
    await carousel.getByTestId('carousel-next').click();
    await carousel.getByTestId('carousel-next').click();
    await expect(status).toHaveText('5–7 / 7');
    await expect(carousel.getByTestId('carousel-next')).toBeDisabled();

    await setWidth(page, '.image-block-carousel', 400);
    await expect.poll(() => fittingSlides(carousel)).toBe(1);
    await expect(status).toHaveText('5 / 7');
    await expect(carousel.getByTestId('carousel-next')).toBeEnabled();

    await carousel.getByTestId('carousel-next').click();
    await expect(status).toHaveText('6 / 7');
    await carousel.getByTestId('carousel-next').click();
    await expect(status).toHaveText('7 / 7');
    await expect(carousel.getByTestId('carousel-next')).toBeDisabled();
  });

  test('removing at the end leaves the window consistent and Next disabled', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(7), 7);
    await setWidth(page, '.image-block-carousel', 1000);

    const carousel = page.getByTestId('image-carousel');
    const status = carousel.getByTestId('carousel-status');
    await carousel.getByTestId('carousel-status').click();
    await page.keyboard.press('End');
    await expect(status).toHaveText('5–7 / 7');

    // The default current image is the first visible one (Shot 5).
    await expect(carousel.locator('[data-carousel-current="true"]').getByTestId('image-caption')).toHaveValue('Shot 5');
    await carousel.getByTestId('carousel-remove').click();
    await expect(status).toHaveText('4–6 / 6');
    await expect(carousel.getByTestId('carousel-next')).toBeDisabled();
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    expect(await savedFile()).not.toContain('attachments/p5.png');
  });

  test('dropping an eighth image at the end updates the counter and enables Next', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, body(7), 7);
    await setWidth(page, '.image-block-carousel', 1000);

    const carousel = page.getByTestId('image-carousel');
    const status = carousel.getByTestId('carousel-status');
    await status.click();
    await page.keyboard.press('End');
    await expect(status).toHaveText('5–7 / 7');

    await carousel.evaluate((element, base64) => {
      const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], 'p8.png', { type: 'image/png' }));
      element.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }));
      element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
    }, PNG.toString('base64'));

    await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(8, { timeout: 15_000 });
    await expect(status).toHaveText('5–7 / 8');
    await expect(carousel.getByTestId('carousel-next')).toBeEnabled();
  });

  test('the counter is translated (ru)', async ({ page, request, vault }) => {
    void vault;
    await page.addInitScript(() => window.localStorage.setItem('gumply:language', 'ru'));
    await open(page, request, body(7), 7);
    await setWidth(page, '.image-block-carousel', 1000);

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    await expect(carousel.getByTestId('carousel-status')).toHaveText('1–3 из 7');
    await expect(carousel.getByTestId('carousel-previous')).toHaveAttribute('aria-label', 'Предыдущее изображение');
    await expect(carousel.getByTestId('carousel-next')).toHaveAttribute('aria-label', 'Следующее изображение');
    // The move/remove pair shows while selected (the same ‹ › as navigation).
    await carousel.locator('[data-carousel-current="true"] img').click();
    await expect(carousel.getByTestId('carousel-remove')).toHaveAttribute('aria-label', 'Удалить изображение 1');
    await expect(carousel.getByTestId('carousel-move-later')).toHaveAttribute('aria-label', 'Переместить изображение 1 позже');
  });
});
