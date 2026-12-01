import fs from 'node:fs/promises';
import path from 'node:path';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';
import { expectPageTitle } from './support/ui';

/**
 * Format v1.5 (D50, plan/image-blocks): the carousel block. One horizontal
 * track of the callout's image lines, snapped per slide, with arrows, a
 * position counter and ←/→/Home/End keys. The images stay ordinary image
 * blocks, so their captions edit as usual.
 */

/** A real 40×30 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAN0lEQVR4nGPQmts/IIhh1OLRoB5NXKPZabQAGS0yRyuJ0WpxtAUy2uYabWWOtqtHexJag7bvBAC2mEN7vU6FZQAAAABJRU5ErkJggg==',
  'base64',
);

const BODY = [
  '# Notes',
  '',
  '> [!carousel] Weekend photos',
  '> ![[a.png]]',
  '> ![[b.png]]',
  '> ![A caption](attachments/c.png)',
  '',
  'Text after.',
  '',
].join('\n');

test.describe('image carousel block (format v1.5)', () => {
  test('shows one slide at a time, moves with arrows and keys, and keeps its bytes', async ({ page, request, vault }) => {
    void vault;
    await fs.writeFile(path.join(E2E_VAULT, 'Notes.md'), BODY);
    await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
    for (const name of ['a.png', 'b.png', 'attachments/c.png']) await fs.writeFile(path.join(E2E_VAULT, name), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Notes');
    await page.goto('/#/Notes');
    await expectPageTitle(page, 'Notes');

    const carousel = page.getByTestId('image-carousel');
    await expect(carousel).toBeVisible();
    await expect(carousel).toHaveAccessibleName('Weekend photos');
    await expect(carousel.locator('[data-testid="image-block"]')).toHaveCount(3);
    const status = carousel.getByTestId('carousel-status');
    await expect(status).toHaveText('Image 1 of 3');
    await expect(carousel.getByTestId('carousel-previous')).toBeDisabled();
    await expect(carousel.getByTestId('carousel-next')).toBeEnabled();

    const track = carousel.locator('[data-node-view-content]');
    await carousel.getByTestId('carousel-next').click();
    await expect(status).toHaveText('Image 2 of 3');
    await expect.poll(() => track.evaluate((element) => (element as HTMLElement).scrollLeft)).toBeGreaterThan(0);
    await carousel.getByTestId('carousel-next').click();
    await expect(status).toHaveText('Image 3 of 3');
    await expect(carousel.getByTestId('carousel-next')).toBeDisabled();

    await carousel.getByTestId('carousel-status').click();
    await page.keyboard.press('ArrowLeft');
    await expect(status).toHaveText('Image 2 of 3');
    await page.keyboard.press('Home');
    await expect(status).toHaveText('Image 1 of 3');
    await page.keyboard.press('End');
    await expect(status).toHaveText('Image 3 of 3');

    // A far edit leaves the callout lines exactly as written.
    const body = page.getByTestId('editor-content');
    await body.getByText('Text after.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' X');
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
    const saved = await fs.readFile(path.join(E2E_VAULT, 'Notes.md'), 'utf8');
    expect(saved).toContain('> [!carousel] Weekend photos\n> ![[a.png]]\n> ![[b.png]]\n> ![A caption](attachments/c.png)');
  });
});
