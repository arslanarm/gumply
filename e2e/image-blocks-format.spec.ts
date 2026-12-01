import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * Format v1.5 (D50, plan/image-blocks), the format half: an exact-form
 * `> [!gallery]` / `> [!carousel]` callout around ordinary image lines is one
 * block; a near miss stays a normal callout; an untouched block keeps every
 * byte on a save (D37); and text can never land inside it (a paragraph there
 * would re-read as a plain callout).
 */

/** A real 40×30 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAN0lEQVR4nGPQmts/IIhh1OLRoB5NXKPZabQAGS0yRyuJ0WpxtAUy2uYabWWOtqtHexJag7bvBAC2mEN7vU6FZQAAAABJRU5ErkJggg==',
  'base64',
);

const BODY = [
  '# Notes',
  '',
  'Target paragraph.',
  '',
  '> [!gallery]  Weekend  photos',
  '> ![[a.png]]',
  '> ![[b.png|300x200]]',
  '> ![A caption|400](attachments/c.png)',
  '',
  '> [!Gallery]',
  '> ![[a.png]]',
  '',
  'Text after.',
  '',
].join('\n');

const GALLERY = '> [!gallery]  Weekend  photos\n> ![[a.png]]\n> ![[b.png|300x200]]\n> ![A caption|400](attachments/c.png)';
const file = () => path.join(E2E_VAULT, 'Notes.md');

async function open(page: Page, request: Parameters<typeof api.listPages>[0]) {
  await fs.writeFile(file(), BODY);
  await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
  for (const name of ['a.png', 'b.png', 'attachments/c.png']) await fs.writeFile(path.join(E2E_VAULT, name), PNG);
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Notes');
  await page.goto('/#/Notes');
  return page.getByTestId('editor-content');
}

async function saved(page: Page) {
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
}

test.describe('image blocks: the exact callout form only (format v1.5)', () => {
  test('reads the gallery, leaves the near miss a callout, and keeps its bytes on a far edit', async ({ page, request, vault }) => {
    void vault;
    const body = await open(page, request);
    const gallery = body.locator('[data-gumply-image-block="gallery"]');
    await expect(gallery).toBeVisible();
    await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(3);
    await expect(gallery.getByTestId('gallery-block-tile').locator('img')).toHaveCount(3);
    await expect(body.locator('.callout[data-callout="Gallery"]')).toHaveCount(1);

    await body.getByText('Target paragraph.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' X');
    await saved(page);
    const savedText = await fs.readFile(file(), 'utf8');
    expect(savedText).toContain(BODY.replace('Target paragraph.', 'Target paragraph. X'));
    expect(savedText).toContain(GALLERY);
    expect(savedText).toContain('> [!Gallery]\n> ![[a.png]]');
  });

  test('typed text never becomes a line inside the block', async ({ page, request, vault }) => {
    void vault;
    const body = await open(page, request);
    // A gallery tile selects the block on a single click; put the caret in the text after it.
    await body.getByText('Text after.', { exact: true }).click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' ZZZ');
    await saved(page);
    const after = await fs.readFile(file(), 'utf8');
    expect(after).not.toMatch(/>\s+ZZZ/);
    expect(after).toContain(GALLERY);
    expect(after).toContain('> [!Gallery]\n> ![[a.png]]');
  });
});

test.describe('image blocks: structural changes stay out (format v1.5)', () => {
  test('paste over a middle image and drop a paragraph: content lands after the block', async ({ page, request, vault }) => {
    void vault;
    const body = await open(page, request);
    const gallery = body.locator('[data-gumply-image-block="gallery"]');
    const images = gallery.getByTestId('gallery-block-tile');
    await images.nth(1).click();

    await body.evaluate((element) => {
      const data = new DataTransfer();
      data.setData('text/plain', 'Pasted line');
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await saved(page);
    let text = await fs.readFile(file(), 'utf8');
    expect(text).toContain('Pasted line');
    expect(text).not.toMatch(/>\s+Pasted line/);
    expect(text.match(/> \[!gallery/g)?.length).toBe(1);

    // A real in-editor move: select the paragraph in the editor, start the drag
    // (so ProseMirror fills view.dragging), and drop it on the middle image.
    const paragraph = body.getByText('Text after.', { exact: true });
    await body.evaluate((editor) => {
      const target = [...editor.querySelectorAll("p")].find((element) => element.textContent === "Text after.");
      if (!target) throw new Error("paragraph not found");
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await paragraph.evaluate((element) => {
      const data = new DataTransfer();
      data.setData("text/plain", element.textContent ?? "");
      element.dispatchEvent(new DragEvent("dragstart", { dataTransfer: data, bubbles: true, cancelable: true }));
    });
    const box = await images.nth(1).boundingBox();
    await body.evaluate((editor, point) => {
      const data = new DataTransfer();
      data.setData("text/plain", "Text after.");
      editor.dispatchEvent(
        new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true, clientX: point.x, clientY: point.y }),
      );
      editor.dispatchEvent(new DragEvent("dragend", { dataTransfer: data, bubbles: true, cancelable: true }));
    }, { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 });
    await saved(page);
    text = await fs.readFile(file(), 'utf8');
    // Moved, not copied: exactly once, after the block.
    expect(text.match(/Text after\./g)?.length).toBe(1);
    expect(text).not.toMatch(/>\s+Text after\./);
    expect(text.match(/> \[!gallery/g)?.length).toBe(1);
    expect(text).toContain(GALLERY);
    expect(text.indexOf("Text after.")).toBeGreaterThan(text.indexOf("> ![A caption|400](attachments/c.png)"));
  });

  test('dragging a single image out cannot split the block (v1 leaves it in)', async ({ page, request, vault }) => {
    void vault;
    const body = await open(page, request);
    const gallery = body.locator('[data-gumply-image-block="gallery"]');
    // plan/image-blocks §4 defers dragging one image out of a block; the drag
    // must not split it into two callouts or lose an image.
    await gallery.getByTestId('gallery-block-tile').first().dragTo(body.getByText('Text after.', { exact: true }));
    await body.getByText('Text after.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' X');
    await saved(page);
    const text = await fs.readFile(file(), 'utf8');
    expect(text.match(/> \[!gallery/g)?.length).toBe(1);
    expect(text).toContain(GALLERY);
    expect(text).toContain('Text after. X');
  });
});

test.describe('gallery block: the shared masonry (format v1.5)', () => {
  test('lays the images out in 2–5 columns by width, with their captions', async ({ page, request, vault }) => {
    void vault;
    const body = await open(page, request);
    const gallery = body.locator('[data-gumply-image-block="gallery"]');
    const columns = () => gallery.locator('.gallery-block-column');
    await expect(gallery.getByTestId('gallery-block-tile')).toHaveCount(3);

    await page.setViewportSize({ width: 420, height: 900 });
    await expect.poll(() => columns().count()).toBe(2);
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect.poll(() => columns().count()).toBeGreaterThanOrEqual(3);

    // Captions come from the image lines (alt, or the file name for an embed).
    await expect(gallery.getByTestId('gallery-block-tile').nth(2)).toHaveAccessibleName('A caption');
    await expect(gallery.getByTestId('gallery-block-tile').nth(2)).toContainText('A caption');
  });
});

test.describe('gallery block: A3 keyboard never edits the hidden source', () => {
  const BODY = ['# Keys', '', 'Above.', '', '> [!gallery] Wall', '> ![[a.png]]', '> ![[b.png]]', '', 'Below.', ''].join('\n');

  test('arrows and Delete/Backspace at the edges select the block and keep the file bytes', async ({ page, request, vault }) => {
    void vault;
    const file = path.join(E2E_VAULT, 'Keys.md');
    await fs.writeFile(file, BODY);
    await fs.mkdir(path.join(E2E_VAULT, 'attachments'), { recursive: true });
    for (const name of ['a.png', 'b.png']) await fs.writeFile(path.join(E2E_VAULT, name), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Keys');
    await page.goto('/#/Keys');
    const editor = page.getByTestId('editor-content');
    const gallery = editor.locator('[data-gumply-image-block="gallery"]');
    await expect(gallery).toBeVisible();
    const above = editor.getByText('Above.', { exact: true });
    const below = editor.getByText('Below.', { exact: true });

    // From the paragraph above: ArrowRight and ArrowDown select the whole block.
    // Delete at that edge selects it too, instead of lifting an image out.
    // From the paragraph below: Backspace, ArrowLeft and ArrowUp select it,
    // instead of entering the hidden source and removing an image.
    const cases: Array<[typeof above, string, string]> = [
      [above, 'End', 'ArrowRight'],
      [above, 'End', 'ArrowDown'],
      [above, 'End', 'Delete'],
      [below, 'Home', 'Backspace'],
      [below, 'Home', 'ArrowLeft'],
      [below, 'Home', 'ArrowUp'],
    ];
    for (const [paragraph, edge, key] of cases) {
      await paragraph.click();
      await page.keyboard.press(edge);
      await page.keyboard.press(key);
      await expect(gallery, `${key} from the paragraph selects the block`).toHaveClass(/is-selected/);
      expect(await fs.readFile(file, 'utf8'), `${key} writes nothing`).toBe(BODY);
    }
  });

  test('mid-line vertical arrows next to a gallery never lose an image when the user types', async ({ page, request, vault }) => {
    void vault;
    const file = path.join(E2E_VAULT, 'Keys3.md');
    const BODY = [
      '# Keys 3',
      '',
      'Top line here.',
      '',
      '> [!gallery] Wall',
      '> ![[green.png]]',
      '> ![[red.png]]',
      '> ![[blue.png]]',
      '',
      'Middle line here.',
      '',
      '> [!gallery] Second',
      '> ![[gold.png]]',
      '',
      'Bottom line here.',
      '',
    ].join('\n');
    await fs.writeFile(file, BODY);
    for (const name of ['green.png', 'red.png', 'blue.png', 'gold.png']) await fs.writeFile(path.join(E2E_VAULT, name), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Keys3');
    await page.goto('/#/Keys3');
    const editor = page.getByTestId('editor-content');
    const galleries = editor.locator('[data-gumply-image-block="gallery"]');
    const top = editor.getByText('Top line here.', { exact: true });
    const bottom = editor.getByText('Bottom line here.', { exact: true });
    await expect(galleries).toHaveCount(2);

    // Vertical motion from the middle of a line would land on a hidden gallery image;
    // it must select the whole block instead, and typing must leave the file alone.
    await top.click();
    await page.keyboard.press('Home');
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowDown');
    await expect(galleries.nth(0), 'ArrowDown mid-line selects the gallery').toHaveClass(/is-selected/);
    expect(await fs.readFile(file, 'utf8'), 'ArrowDown mid-line writes nothing').toBe(BODY);
    await page.keyboard.type('x');
    expect(await fs.readFile(file, 'utf8'), 'typing on the selected gallery writes nothing').toBe(BODY);

    await bottom.click();
    await page.keyboard.press('Home');
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowUp');
    await expect(galleries.nth(1), 'ArrowUp mid-line selects the gallery').toHaveClass(/is-selected/);
    expect(await fs.readFile(file, 'utf8'), 'ArrowUp mid-line writes nothing').toBe(BODY);
    await page.keyboard.type('y');
    expect(await fs.readFile(file, 'utf8'), 'typing on the selected gallery writes nothing').toBe(BODY);
  });

  test('a list edge and the carousel never lift an image out, and Delete on a selected block keeps it', async ({ page, request, vault }) => {
    void vault;
    const file = path.join(E2E_VAULT, 'Keys2.md');
    const BODY = [
      '# Keys 2',
      '',
      'Top line here.',
      '',
      '> [!gallery] Wall',
      '> ![[green.png]]',
      '> ![[red.png]]',
      '> ![[blue.png]]',
      '',
      'Middle line here.',
      '',
      '> [!carousel] Strip',
      '> ![[gold.png]]',
      '> ![[red.png]]',
      '',
      'Bottom line here.',
      '',
      '- item one',
      '- item two',
      '',
      '> [!gallery] Second',
      '> ![[gold.png]]',
      '',
      'Para A.',
      '',
      'Para B.',
      '',
    ].join('\n');
    await fs.writeFile(file, BODY);
    for (const name of ['green.png', 'red.png', 'blue.png', 'gold.png']) await fs.writeFile(path.join(E2E_VAULT, name), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Keys2');
    await page.goto('/#/Keys2');
    const editor = page.getByTestId('editor-content');
    const galleries = editor.locator('[data-gumply-image-block="gallery"]');
    const wall = galleries.nth(0);
    const second = galleries.nth(1);
    const carousel = editor.locator('[data-gumply-image-block="carousel"]');
    const top = editor.getByText('Top line here.', { exact: true });
    const middle = editor.getByText('Middle line here.', { exact: true });
    const bottom = editor.getByText('Bottom line here.', { exact: true });
    const itemTwo = editor.getByText('item two', { exact: true });
    await expect(wall).toBeVisible();
    await expect(carousel).toBeVisible();
    await expect(second).toBeVisible();

    // Delete at the end of the list above the second gallery, and at the carousel's
    // edges, selects the block instead of lifting an image out.
    const edgeCases: Array<[typeof top, string, string, typeof wall]> = [
      [itemTwo, 'End', 'Delete', second],
      [middle, 'End', 'Delete', carousel],
      [bottom, 'Home', 'Backspace', carousel],
    ];
    for (const [line, edge, key, block] of edgeCases) {
      await line.click();
      await page.keyboard.press(edge);
      await page.keyboard.press(key);
      await expect(block, `${key} at this edge selects the block`).toHaveClass(/is-selected/);
      expect(await fs.readFile(file, 'utf8'), `${key} at this edge writes nothing`).toBe(BODY);
    }

    // "Arrow onto it, then Delete": the block is selected, and Delete must not
    // remove it or take an image out.
    const selectedThenDelete: Array<[typeof top, string, string, typeof wall]> = [
      [top, 'End', 'ArrowRight', wall],
      [middle, 'End', 'ArrowDown', carousel],
      [bottom, 'Home', 'ArrowUp', carousel],
    ];
    for (const [line, edge, arrow, block] of selectedThenDelete) {
      await line.click();
      await page.keyboard.press(edge);
      await page.keyboard.press(arrow);
      await expect(block, `${arrow} selects the block`).toHaveClass(/is-selected/);
      await page.keyboard.press('Delete');
      expect(await fs.readFile(file, 'utf8'), `Delete on the selected block writes nothing`).toBe(BODY);
    }

    // Vertical motion next to the carousel selects the carousel itself (it used to
    // jump the caret to the top of the page), and typing leaves the file alone.
    await middle.click();
    await page.keyboard.press('Home');
    for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowDown');
    await expect(carousel, 'ArrowDown mid-line selects the carousel').toHaveClass(/is-selected/);
    expect(await fs.readFile(file, 'utf8'), 'ArrowDown next to the carousel writes nothing').toBe(BODY);
    await page.keyboard.type('z');
    expect(await fs.readFile(file, 'utf8'), 'typing on the selected carousel writes nothing').toBe(BODY);

    await bottom.click();
    await page.keyboard.press('Home');
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowUp');
    await expect(carousel, 'ArrowUp mid-line selects the carousel').toHaveClass(/is-selected/);
    expect(await fs.readFile(file, 'utf8'), 'ArrowUp next to the carousel writes nothing').toBe(BODY);
    await page.keyboard.type('w');
    expect(await fs.readFile(file, 'utf8'), 'typing on the selected carousel writes nothing').toBe(BODY);

    // Shift+ArrowDown still extends a text selection; it must not turn into a block selection.
    await top.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+ArrowDown');
    await expect(wall, 'Shift+ArrowDown leaves the text selection').not.toHaveClass(/is-selected/);
  });
});
