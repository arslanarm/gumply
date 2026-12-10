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

  test('mid-line vertical arrows select the block and typing lands after it', async ({ page, request, vault }) => {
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

    // Vertical motion from the middle of a line selects the whole gallery; typing
    // goes into the textblock after it, never into the block.
    await top.click();
    await page.keyboard.press('Home');
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowDown');
    await expect(galleries.nth(0), 'ArrowDown mid-line selects the gallery').toHaveClass(/is-selected/);
    expect(await fs.readFile(file, 'utf8'), 'ArrowDown mid-line writes nothing').toBe(BODY);
    await page.keyboard.type('x');
    await saved(page);
    let text = await fs.readFile(file, 'utf8');
    expect(text).toContain('> [!gallery] Wall');
    for (const name of ['green.png', 'red.png', 'blue.png']) expect(text, `${name} survives typing`).toContain(`![[${name}]]`);
    expect(text).toContain('xMiddle line here.');
    await page.keyboard.press('Control+z');
    await saved(page);
    expect(await fs.readFile(file, 'utf8'), 'undo restores the exact bytes').toBe(BODY);

    await bottom.click();
    await page.keyboard.press('Home');
    for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowUp');
    await expect(galleries.nth(1), 'ArrowUp mid-line selects the gallery').toHaveClass(/is-selected/);
    expect(await fs.readFile(file, 'utf8'), 'ArrowUp mid-line writes nothing').toBe(BODY);
    await page.keyboard.type('y');
    await saved(page);
    text = await fs.readFile(file, 'utf8');
    expect(text).toContain('> [!gallery] Second');
    expect(text).toContain('![[gold.png]]');
    expect(text).toContain('yBottom line here.');
    await page.keyboard.press('Control+z');
    await saved(page);
    expect(await fs.readFile(file, 'utf8'), 'undo restores the exact bytes').toBe(BODY);
  });

  test('Delete removes a selected block whole, and edges never lift an image out', async ({ page, request, vault }) => {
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
    const selectionText = () =>
      page.evaluate(() => {
        const selection = window.getSelection();
        const node = selection?.anchorNode;
        if (!node) return '';
        const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
        return element?.textContent ?? '';
      });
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

    // Delete/Backspace on a selected block removes the whole block in one step,
    // never a single image; undo restores the exact bytes.
    const deletes: Array<[typeof top, string, string, typeof wall, string]> = [
      [top, 'End', 'ArrowRight', wall, '> [!gallery] Wall'],
      [bottom, 'Home', 'ArrowUp', carousel, '> [!carousel] Strip'],
    ];
    for (const [line, edge, arrow, block, marker] of deletes) {
      await line.click();
      await page.keyboard.press(edge);
      await page.keyboard.press(arrow);
      await expect(block, `${arrow} selects the block`).toHaveClass(/is-selected/);
      await page.keyboard.press('Delete');
      await saved(page);
      const removed = await fs.readFile(file, 'utf8');
      expect(removed, 'the whole block is gone').not.toContain(marker);
      expect(removed, 'the rest of the page is untouched').toContain('Para A.');
      await page.keyboard.press('Control+z');
      await saved(page);
      expect(await fs.readFile(file, 'utf8'), 'undo restores the exact bytes').toBe(BODY);
    }

    // Vertical motion next to the carousel selects the carousel itself (not the top
    // of the page), and typing goes into the textblock after it.
    await middle.click();
    await page.keyboard.press('Home');
    for (let i = 0; i < 5; i += 1) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowDown');
    await expect(carousel, 'ArrowDown mid-line selects the carousel').toHaveClass(/is-selected/);
    expect(await fs.readFile(file, 'utf8'), 'ArrowDown next to the carousel writes nothing').toBe(BODY);
    await page.keyboard.type('z');
    await saved(page);
    let text = await fs.readFile(file, 'utf8');
    expect(text).toContain('> [!carousel] Strip');
    expect(text).toContain('![[gold.png]]');
    expect(text).toContain('zBottom line here.');
    await page.keyboard.press('Control+z');
    await saved(page);
    expect(await fs.readFile(file, 'utf8')).toBe(BODY);

    // The carousel jump is fixed: ArrowUp below selects the carousel, and a second
    // ArrowUp leaves it for the end of the paragraph above (never the page top).
    await bottom.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowUp');
    await expect(carousel, 'ArrowUp from below selects the carousel').toHaveClass(/is-selected/);
    await page.keyboard.press('ArrowUp');
    await expect(carousel, 'the second ArrowUp leaves the carousel').not.toHaveClass(/is-selected/);
    await expect.poll(selectionText, 'the second ArrowUp reaches the paragraph above').toContain('Middle line here.');

    // Shift+ArrowDown still extends a text selection; it must not turn into a block selection.
    await top.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+ArrowDown');
    await expect(wall, 'Shift+ArrowDown leaves the text selection').not.toHaveClass(/is-selected/);
  });

  test('vertical take-over only happens on the visual edge line', async ({ page, request, vault }) => {
    void vault;
    const file = path.join(E2E_VAULT, 'Keys5.md');
    const alpha = `Alpha ${'word '.repeat(70)}end Alpha.`;
    const bravo = `Bravo ${'word '.repeat(70)}end Bravo.`;
    const charlie = `Charlie ${'word '.repeat(70)}end Charlie.`;
    const BODY = [
      '# Keys 5',
      '',
      alpha,
      '',
      '> [!carousel] Strip',
      '> ![[gold.png]]',
      '',
      bravo,
      '',
      '> [!gallery] Wall',
      '> ![[green.png]]',
      '',
      charlie,
      '',
      '- item one',
      '- item two',
      '',
      '> [!gallery] Second',
      '> ![[gold.png]]',
      '',
      'End line.',
      '',
    ].join('\n');
    await page.setViewportSize({ width: 560, height: 900 });
    await fs.writeFile(file, BODY);
    for (const name of ['green.png', 'gold.png']) await fs.writeFile(path.join(E2E_VAULT, name), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Keys5');
    await page.goto('/#/Keys5');
    const editor = page.getByTestId('editor-content');
    const galleries = editor.locator('[data-gumply-image-block="gallery"]');
    const carousel = editor.locator('[data-gumply-image-block="carousel"]');
    const wall = galleries.nth(0);
    const second = galleries.nth(1);
    const longA = editor.getByText(/^Alpha /);
    const longC = editor.getByText(/^Charlie /);
    const itemOne = editor.getByText('item one', { exact: true });
    const selectionText = () =>
      page.evaluate(() => {
        const selection = window.getSelection();
        const node = selection?.anchorNode;
        if (!node) return '';
        const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as HTMLElement);
        return element?.textContent ?? '';
      });

    // A 2-item list above a gallery: ArrowDown from item one stays in the list.
    await itemOne.click();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowDown');
    await expect.poll(selectionText, 'ArrowDown reaches item two').toContain('item two');
    await expect(second, 'ArrowDown does not skip to the gallery').not.toHaveClass(/is-selected/);
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowDown');
    await expect(second, 'the second ArrowDown selects the gallery').toHaveClass(/is-selected/);

    // A wrapped paragraph above a carousel: only the visual last line selects it.
    await longA.scrollIntoViewIfNeeded();
    const boxA = await longA.boundingBox();
    expect(boxA).not.toBeNull();
    await longA.click({ position: { x: 20, y: 8 } });
    await expect.poll(selectionText, 'the caret is in the paragraph').toContain('Alpha');
    await page.keyboard.press('ArrowDown');
    await expect(carousel, 'ArrowDown inside the paragraph does not skip it').not.toHaveClass(/is-selected/);
    await expect.poll(selectionText).toContain('Alpha');
    await longA.click({ position: { x: 20, y: boxA!.height - 8 } });
    await page.keyboard.press('ArrowDown');
    await expect(carousel, 'ArrowDown on the last line selects the carousel').toHaveClass(/is-selected/);

    // A wrapped paragraph below a gallery: only the visual first line selects it.
    await longC.scrollIntoViewIfNeeded();
    const boxC = await longC.boundingBox();
    expect(boxC).not.toBeNull();
    await longC.click({ position: { x: 20, y: boxC!.height - 8 } });
    await expect.poll(selectionText, 'the caret is in the lower paragraph').toContain('Charlie');
    await page.keyboard.press('ArrowUp');
    await expect(wall, 'ArrowUp inside the paragraph does not skip it').not.toHaveClass(/is-selected/);
    await expect.poll(selectionText).toContain('Charlie');
    await longC.click({ position: { x: 20, y: 8 } });
    await page.keyboard.press('ArrowUp');
    await expect(wall, 'ArrowUp on the first line selects the gallery').toHaveClass(/is-selected/);
  });

  test('IME composition on a selected gallery lands after the block', async ({ page, request, vault }) => {
    void vault;
    const file = path.join(E2E_VAULT, 'Ime1.md');
    const BODY = ['# Ime 1', '', 'Top line here.', '', '> [!gallery] Wall', '> ![[green.png]]', '', 'Middle line here.', ''].join('\n');
    await fs.writeFile(file, BODY);
    await fs.writeFile(path.join(E2E_VAULT, 'green.png'), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Ime1');
    await page.goto('/#/Ime1');
    const editor = page.getByTestId('editor-content');
    const gallery = editor.locator('[data-gumply-image-block="gallery"]');
    await editor.getByText('Top line here.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    await expect(gallery).toHaveClass(/is-selected/);

    const client = await page.context().newCDPSession(page);
    await client.send('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
    await client.send('Input.insertText', { text: '日本' });
    await client.detach();
    await saved(page);

    const text = await fs.readFile(file, 'utf8');
    expect(text).toContain('> [!gallery] Wall');
    expect(text).toContain('![[green.png]]');
    expect(text, 'the composed text lands after the block').toContain('日本Middle line here.');
  });

  test('IME composition on a selected carousel lands after the block', async ({ page, request, vault }) => {
    void vault;
    const file = path.join(E2E_VAULT, 'Ime2.md');
    const BODY = ['# Ime 2', '', 'Middle line here.', '', '> [!carousel] Strip', '> ![[gold.png]]', '', 'Bottom line here.', ''].join('\n');
    await fs.writeFile(file, BODY);
    await fs.writeFile(path.join(E2E_VAULT, 'gold.png'), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Ime2');
    await page.goto('/#/Ime2');
    const editor = page.getByTestId('editor-content');
    const carousel = editor.locator('[data-gumply-image-block="carousel"]');
    await editor.getByText('Bottom line here.', { exact: true }).click();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowUp');
    await expect(carousel).toHaveClass(/is-selected/);

    const client = await page.context().newCDPSession(page);
    await client.send('Input.imeSetComposition', { text: 'かな', selectionStart: 2, selectionEnd: 2 });
    await client.send('Input.insertText', { text: 'かな' });
    await client.detach();
    await saved(page);

    const text = await fs.readFile(file, 'utf8');
    expect(text).toContain('> [!carousel] Strip');
    expect(text).toContain('![[gold.png]]');
    expect(text, 'the composed text lands after the block').toContain('かなBottom line here.');
  });

  test('IME composition on a selected block last on the page creates a paragraph after it', async ({ page, request, vault }) => {
    void vault;
    const file = path.join(E2E_VAULT, 'Ime3.md');
    const BODY = ['# Ime 3', '', 'Top line here.', '', '> [!gallery] Last', '> ![[blue.png]]', ''].join('\n');
    await fs.writeFile(file, BODY);
    await fs.writeFile(path.join(E2E_VAULT, 'blue.png'), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Ime3');
    await page.goto('/#/Ime3');
    const editor = page.getByTestId('editor-content');
    const gallery = editor.locator('[data-gumply-image-block="gallery"]');
    await editor.getByText('Top line here.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    await expect(gallery).toHaveClass(/is-selected/);

    const client = await page.context().newCDPSession(page);
    await client.send('Input.imeSetComposition', { text: '末尾', selectionStart: 2, selectionEnd: 2 });
    await client.send('Input.insertText', { text: '末尾' });
    await client.detach();
    await saved(page);

    const text = await fs.readFile(file, 'utf8');
    expect(text).toContain('> [!gallery] Last');
    expect(text).toContain('![[blue.png]]');
    expect(text.indexOf('末尾'), 'a paragraph is created after the block').toBeGreaterThan(text.indexOf('![[blue.png]]'));
    expect(text.trimEnd().endsWith('末尾')).toBe(true);
  });

  test('a cancelled IME composition leaves the page unchanged', async ({ page, request, vault }) => {
    void vault;
    const file = path.join(E2E_VAULT, 'Ime4.md');
    const BODY = [
      '# Ime 4',
      '',
      'Top line here.',
      '',
      '> [!gallery] Wall',
      '> ![[green.png]]',
      '',
      'Middle line here.',
      '',
      '> [!gallery] Last',
      '> ![[blue.png]]',
      '',
    ].join('\n');
    await fs.writeFile(file, BODY);
    for (const name of ['green.png', 'blue.png']) await fs.writeFile(path.join(E2E_VAULT, name), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Ime4');
    await page.goto('/#/Ime4');
    const editor = page.getByTestId('editor-content');
    const galleries = editor.locator('[data-gumply-image-block="gallery"]');
    const wall = galleries.nth(0);
    const last = galleries.nth(1);
    const client = await page.context().newCDPSession(page);
    const cancel = async () => {
      await client.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
      await client.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
      await client.send('Input.insertText', { text: '' });
    };

    // The block has a textblock after it.
    await editor.getByText('Top line here.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    await expect(wall).toHaveClass(/is-selected/);
    await cancel();
    // An in-editor check: the paragraph after the block must still be there (not just the bytes).
    await expect(editor.getByText('Middle line here.', { exact: true })).toBeVisible();
    expect(await fs.readFile(file, 'utf8'), 'a cancelled composition in the next paragraph writes nothing').toBe(BODY);

    // The block is last on the page: the paragraph created for the composition goes too.
    await editor.getByText('Middle line here.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowDown');
    await expect(last).toHaveClass(/is-selected/);
    await cancel();
    await expect(editor.getByText('Middle line here.', { exact: true })).toBeVisible();
    expect(await fs.readFile(file, 'utf8'), 'a cancelled composition does not leave a paragraph behind').toBe(BODY);

    // The handler only touched the selected block: a cancel in a plain paragraph
    // still behaves exactly as ProseMirror does.
    await editor.getByText('Middle line here.', { exact: true }).click();
    await page.keyboard.press('End');
    await cancel();
    await expect(editor.getByText('Middle line here.', { exact: true })).toBeVisible();
    expect(await fs.readFile(file, 'utf8'), 'a cancelled composition in a plain paragraph writes nothing').toBe(BODY);
    await client.detach();
  });

  test('a stale composition record never deletes later text', async ({ page, request, vault }) => {
    void vault;
    const file = path.join(E2E_VAULT, 'Ime5.md');
    const BODY = [
      '# Ime 5',
      '',
      '> [!gallery] Wall',
      '> ![[green.png]]',
      '',
      'Middle line here.',
      '',
      'Bottom line here.',
      '',
    ].join('\n');
    await fs.writeFile(file, BODY);
    await fs.writeFile(path.join(E2E_VAULT, 'green.png'), PNG);
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Ime5');
    await page.goto('/#/Ime5');
    const editor = page.getByTestId('editor-content');
    const gallery = editor.locator('[data-gumply-image-block="gallery"]');
    await editor.getByTestId('gallery-block-tile').click();
    await expect(gallery).toHaveClass(/is-selected/);

    // A composition starts on the selected block and its `compositionend` is never
    // delivered (focus loss mid-composition); the record would be stale.
    await page.evaluate(() => {
      document.querySelector('[data-testid="editor-content"]')?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    // The user moves to another paragraph and a later composition is cancelled there.
    await editor.getByText('Bottom line here.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.evaluate(() => {
      const content = document.querySelector('[data-testid="editor-content"]');
      content?.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      content?.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
    });
    // Give the autosave a chance to write; a stale record must not have changed anything.
    await page.waitForTimeout(1200);
    expect(await fs.readFile(file, 'utf8'), 'the stale record deletes nothing').toBe(BODY);
  });


});
