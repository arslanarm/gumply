import fs from 'node:fs/promises';
import path from 'node:path';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';
import { expectPageTitle } from './support/ui';

/**
 * Format v1.5 (D50, plan/image-blocks): HTML export renders the gallery and
 * carousel as .md-gallery / .md-carousel with every image (inlined), never as
 * a callout with its raw marker text.
 */

/** A real 40×30 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAN0lEQVR4nGPQmts/IIhh1OLRoB5NXKPZabQAGS0yRyuJ0WpxtAUy2uYabWWOtqtHexJag7bvBAC2mEN7vU6FZQAAAABJRU5ErkJggg==',
  'base64',
);

const BODY = [
  '# Trip',
  '',
  '> [!gallery] Weekend photos',
  '> ![[a.png]]',
  '> ![A caption|300](attachments/b.png)',
  '> ![[a.png]]',
  '> ![A caption|300](attachments/b.png)',
  '',
  '> [!carousel] Slides',
  '> ![[a.png]]',
  '> ![Meadow](attachments/b.png)',
  '> ![[a.png]]',
  '> ![Meadow](attachments/b.png)',
  '',
].join('\n');

test('HTML export renders image blocks with every image inlined', async ({ page, request, vault }) => {
  void vault;
  await fs.writeFile(path.join(E2E_VAULT, 'Trip.md'), BODY);
  await fs.writeFile(path.join(E2E_VAULT, 'a.png'), PNG);
  await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
  await fs.writeFile(path.join(E2E_VAULT, 'attachments/b.png'), PNG);
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Trip');
  await page.goto('/#/Trip');
  await expectPageTitle(page, 'Trip');

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await page.keyboard.type('export');
  await page.getByTestId('search-export-html').click();
  await expect(page.getByTestId('export-dialog')).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('export-confirm').click()]);
  const file = test.info().outputPath('Trip.html');
  await download.saveAs(file);
  const html = await fs.readFile(file, 'utf8');

  expect(html.match(/class="md-gallery"/g)?.length).toBe(1);
  expect(html.match(/class="md-carousel"/g)?.length).toBe(1);
  expect(html).toContain('data-image-block-label="Weekend photos"');
  // Both images in the gallery are data URIs; the caption stays on its image.
  const gallery = html.slice(html.indexOf('class="md-gallery"'), html.indexOf('class="md-carousel"'));
  expect(gallery.match(/src="data:image\/png;base64,/g)?.length).toBe(4);
  expect(gallery).toContain('alt="A caption"');
  expect(html).not.toContain('&lt;span');
});

test('the PDF document wraps the carousel and keeps every image on the page', async ({ page, request, vault }) => {
  void vault;
  await fs.writeFile(path.join(E2E_VAULT, 'Trip.md'), BODY);
  await fs.writeFile(path.join(E2E_VAULT, 'a.png'), PNG);
  await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
  await fs.writeFile(path.join(E2E_VAULT, 'attachments/b.png'), PNG);
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Trip');
  await page.goto('/#/Trip');
  await expectPageTitle(page, 'Trip');

  await page.evaluate(() => {
    (window as unknown as { __printed: string[] }).__printed = [];
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLIFrameElement && node.dataset.testid === 'print-frame') {
            node.addEventListener('load', () => {
              const view = node.contentWindow as (Window & { print: () => void }) | null;
              if (view) view.print = () => (window as unknown as { __printed: string[] }).__printed.push(node.srcdoc);
            }, { capture: true });
          }
        }
      }
    }).observe(document.body, { childList: true });
  });

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await page.keyboard.type('pdf');
  await page.getByTestId('search-export-pdf').click();
  await page.getByTestId('export-confirm').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __printed: string[] }).__printed.length)).toBe(1);
  const printed = await page.evaluate(() => (window as unknown as { __printed: string[] }).__printed[0]!);
  expect(printed).toContain('class="md-gallery"');
  expect(printed).toContain('class="md-carousel"');

  const viewer = await page.context().newPage();
  await viewer.setContent(printed);
  await viewer.emulateMedia({ media: 'print' });
  const wrap = await viewer.locator('.export-body .md-carousel').evaluate((element) => getComputedStyle(element).flexWrap);
  expect(wrap).toBe('wrap');
  const width = await viewer.locator('.export-body .md-carousel').evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth }));
  expect(width.scroll).toBeLessThanOrEqual(width.client + 1);
  await expect(viewer.locator('.export-body .md-carousel img')).toHaveCount(4);
  await expect(viewer.locator('.export-body .md-gallery img')).toHaveCount(4);
  // #dymugmuk (P3): the lone last slide keeps its slide width, and a small image is not upscaled.
  const lastSlide = viewer.locator('.export-body .md-carousel > p').last();
  expect(await lastSlide.evaluate((element) => getComputedStyle(element).flexGrow)).toBe('0');
  const last = await lastSlide.locator('img').evaluate((image) => ({
    width: image.getBoundingClientRect().width,
    natural: image.naturalWidth,
  }));
  expect(last.natural).toBeGreaterThan(0);
  expect(last.width).toBeLessThanOrEqual(last.natural + 1);
  // More than one column/row: the images do not all sit at one x.
  const xs = (selector: string) =>
    viewer.locator(selector).evaluateAll((images) => images.map((image) => Math.round(image.getBoundingClientRect().x)));
  expect(new Set(await xs('.export-body .md-gallery img')).size).toBeGreaterThanOrEqual(2);
  expect(new Set(await xs('.export-body .md-carousel img')).size).toBeGreaterThanOrEqual(2);

  // The title sits above the layout, not inside it: its bottom is above every
  // image, and the gallery's columns start at the same y.
  for (const selector of ['.export-body .md-gallery', '.export-body .md-carousel']) {
    const layout = viewer.locator(selector);
    const titleBottom = await layout.evaluate((element) => {
      const previous = element.previousElementSibling;
      return previous instanceof HTMLElement && previous.classList.contains("md-image-block-title")
        ? previous.getBoundingClientRect().bottom
        : null;
    });
    if (titleBottom === null) continue;
    const imageTops = await layout.locator('img').evaluateAll((images) => images.map((image) => image.getBoundingClientRect().top));
    expect(titleBottom).toBeLessThanOrEqual(Math.min(...imageTops));
  }
  const columnTops = await viewer.locator('.export-body .md-gallery img').evaluateAll((images) => {
    const first = new Map<number, number>();
    for (const image of images) {
      const rect = image.getBoundingClientRect();
      if (!first.has(Math.round(rect.x))) first.set(Math.round(rect.x), Math.round(rect.y));
    }
    return [...first.values()];
  });
  expect(new Set(columnTops).size).toBe(1);
  await viewer.close();
});
