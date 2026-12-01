import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * Spoilers (format v1.5, D50): the real editor path — markdown → HTML → parseHTML — must keep the
 * `||` mark, so editing the paragraph that holds one cannot delete it. The reveal is a view state.
 */

const file = () => path.join(E2E_VAULT, 'Spoilers.md');

async function open(page: Page, request: Parameters<typeof api.listPages>[0], text: string) {
  await fs.writeFile(file(), text);
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Spoilers');
  await page.goto('/#/Spoilers');
  await expect(page.getByTestId('editor-content')).toBeVisible();
}

async function saved(page: Page) {
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
}

const SPOILER = 'Intro line.\n\nBefore ||the secret|| after.\n';

test.describe('inline spoilers through the editor', () => {
  test('editing inside the spoiler paragraph keeps the || bytes (data loss guard)', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, SPOILER);
    await page.getByTestId('editor-content').getByText('after.', { exact: false }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' X');
    await saved(page);
    expect(await fs.readFile(file(), 'utf8')).toBe('Intro line.\n\nBefore ||the secret|| after. X\n');
  });

  test('hidden by default; a click reveals the words (style and accessible text)', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, SPOILER);
    const spoiler = page.getByTestId('editor-content').locator('.md-spoiler').first();
    await expect(spoiler).toHaveCount(1);
    // Hidden: the text is transparent.
    const hiddenColor = await spoiler.evaluate((element) => getComputedStyle(element).color);
    expect(hiddenColor).toMatch(/rgba\(.+,\s*0\)|transparent/);

    await spoiler.click();
    const revealed = spoiler.locator('.is-revealed');
    await expect(revealed).toHaveCount(1);
    const revealedColor = await revealed.evaluate((element) => getComputedStyle(element).color);
    expect(revealedColor).not.toBe(hiddenColor);
    expect(revealedColor).not.toMatch(/rgba\(.+,\s*0\)|transparent/);
    // The words are the accessible text now (no aria-label hiding them).
    await expect(revealed).toHaveText('the secret');
  });

  test('a hidden spoiler masks wikilinks, colours, highlights and tags, and is announced once', async ({ page, request, vault }) => {
    void vault;
    const rich =
      'A ||plain [[Intro]] <span style="color: var(--color-red);">red</span> ==hi== #tag end|| tail.\n';
    await open(page, request, rich);
    const editor = page.getByTestId('editor-content');
    const spoiler = editor.locator('.md-spoiler').first();
    await expect(spoiler).toHaveCount(1);

    // Every painting descendant is cleared: colour, backgrounds and decorations.
    const painted = await spoiler.evaluate((element) =>
      [element, ...element.querySelectorAll('*')]
        .filter((node) => (node.textContent ?? '').trim().length > 0)
        .map((node) => ({
          root: node === element,
          color: getComputedStyle(node).color,
          background: getComputedStyle(node).backgroundColor,
        })),
    );
    expect(painted.length).toBeGreaterThan(1);
    for (const style of painted) {
      expect(style.color).toMatch(/rgba\(.+,\s*0\)|transparent/);
      // The root mark keeps its own mask wash; every descendant must not paint its own.
      if (!style.root) expect(style.background).toMatch(/rgba\(.+,\s*0\)|transparent/);
    }

    // One announcement, and the hidden words are not in the accessible text.
    await expect(editor.locator('.md-spoiler-label')).toHaveText('Spoiler, hidden');
    await expect.poll(async () => spoiler.locator('[aria-hidden="true"]').count()).toBeGreaterThan(0);
    const hiddenSnapshot = await editor.ariaSnapshot();
    expect(hiddenSnapshot).toContain('Spoiler, hidden');
    expect(hiddenSnapshot).not.toContain('red');

    // Revealed: no label, and the inner colours are their own again.
    await spoiler.click();
    await expect(editor.locator('.md-spoiler-label')).toHaveCount(0);
    const red = spoiler.locator('.md-text-color').first();
    await expect(red).toHaveCount(1);
    expect(await red.evaluate((element) => getComputedStyle(element).color)).toMatch(/rgb\(233,\s*49,\s*71\)/);
  });

  test('forced colours shows the words inside a hidden spoiler', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 'A ||the secret|| end.\n');
    await page.emulateMedia({ forcedColors: 'active' });
    const spoiler = page.getByTestId('editor-content').locator('.md-spoiler').first();
    const colors = await spoiler.evaluate((element) => {
      const nodes = [element, ...element.querySelectorAll('*')].filter((node) => (node.textContent ?? '').trim().length > 0);
      return nodes.map((node) => getComputedStyle(node).color);
    });
    for (const color of colors) expect(color).not.toMatch(/rgba\(.+,\s*0\)|transparent/);
    const snapshot = await page.getByTestId('editor-content').ariaSnapshot();
    expect(snapshot).toContain('Spoiler, hidden');
    await page.emulateMedia({ forcedColors: 'none' });
  });

  test('Mod+Alt+S wraps a selection, reloads as a spoiler and reveals', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 'Intro line.\n\nHello world.\n');
    const body = page.getByTestId('editor-content');
    await body.getByText('Hello world.', { exact: true }).click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+End');
    await page.keyboard.press('ControlOrMeta+Alt+s');
    await saved(page);
    expect(await fs.readFile(file(), 'utf8')).toBe('Intro line.\n\n||Hello world.||\n');

    await page.reload();
    const spoiler = body.locator('.md-spoiler').first();
    await expect(spoiler).toHaveText('Hello world.');
    await spoiler.click();
    await expect(spoiler.locator('.is-revealed')).toHaveCount(1);
  });
});

test.describe('other spoiler forms', () => {
  test('a spoiler in a table cell: escaped bytes survive an edit elsewhere', async ({ page, request, vault }) => {
    void vault;
    const text = 'Intro line.\n\n| A |\n|---|\n| \\|\\|the secret\\|\\| |\n\nTarget paragraph.\n';
    await open(page, request, text);
    await expect(page.getByTestId('editor-content').locator('.md-spoiler')).toHaveText('the secret');
    await page.getByTestId('editor-content').getByText('Target paragraph.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' X');
    await saved(page);
    expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
  });

  test('/spoiler inserts a closed block spoiler; the fold reveals it and writes nothing', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 'Intro line.\n');
    const body = page.getByTestId('editor-content');
    await body.getByText('Intro line.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/spoiler');
    await expect(page.getByTestId('slash-menu-item-spoiler')).toBeVisible();
    await page.keyboard.press('Enter');
    await page.keyboard.type('the secret');
    await saved(page);
    const written = await fs.readFile(file(), 'utf8');
    expect(written).toBe('Intro line.\n\n> [!spoiler]-\n> the secret\n');

    await page.reload();
    const callout = page.getByTestId('editor-content').getByTestId('callout');
    await expect(callout).toHaveClass(/is-closed/);
    await callout.getByTestId('callout-fold').click();
    await expect(callout).not.toHaveClass(/is-closed/);
    // Fold state is view state: the file is unchanged.
    expect(await fs.readFile(file(), 'utf8')).toBe(written);
  });

  test('search finds words inside an inline and a closed block spoiler', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 'Inline ||thesecretword|| here.\n\n> [!spoiler]- Ending\n> theblocksecret\n');
    await expect.poll(async () => (await api.search(request, 'thesecretword')).length, { timeout: 10_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await api.search(request, 'theblocksecret')).length, { timeout: 10_000 }).toBeGreaterThan(0);
  });
});
