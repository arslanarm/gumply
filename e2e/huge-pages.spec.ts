import { test, expect, type Page } from './fixtures';

const BLOCKS = 5000;

function hugeBlocks(count = BLOCKS): string {
  return Array.from({ length: count }, (_, i) => `Paragraph ${i}`).join('\n\n');
}

function expectedText(count = BLOCKS): string {
  return Array.from({ length: count }, (_, i) => `Paragraph ${i}`).join('\n\n');
}

async function enableWindowing(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __gumplyWindowingEnabled?: boolean }).__gumplyWindowingEnabled = true;
  });
}

async function openHuge(page: Page, vault: { seed: (pages: { title: string; content: string }[]) => Promise<unknown> }): Promise<void> {
  await enableWindowing(page);
  await vault.seed([{ title: 'Huge Window', content: hugeBlocks() }]);
  await page.goto('/');
  const editor = page.getByTestId('editor-content');
  await expect(editor).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => page.locator('.gumply-window-placeholder').count(), { timeout: 60_000 }).toBeGreaterThan(0);
  await expect(editor.locator('p').first()).toHaveText('Paragraph 0', { timeout: 30_000 });
}

async function copyAll(page: Page, editor: ReturnType<Page['getByTestId']>): Promise<string> {
  await editor.locator('p').first().click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 20_000 }).toBe(expectedText());
  return page.evaluate(() => navigator.clipboard.readText());
}

test.describe('windowed huge pages (#4ynb2s8t)', () => {
  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  });

  test('select all, copy, cut, delete and undo across the window keep the whole page', async ({ page, vault }) => {
    test.setTimeout(240_000);
    await openHuge(page, vault);
    const editor = page.getByTestId('editor-content');

    // Select all + copy gives the whole page even though the middle is placeholders.
    await copyAll(page, editor);

    // Cut gives the same text and empties the page; undo restores all blocks and the window.
    await editor.locator('p').first().click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+x');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 20_000 }).toBe(expectedText());
    await expect.poll(async () => (await editor.innerText()).trim(), { timeout: 20_000 }).toBe('');
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => editor.innerText(), { timeout: 30_000 }).toContain('Paragraph 0');
    await expect.poll(() => page.locator('.gumply-window-placeholder').count(), { timeout: 30_000 }).toBeGreaterThan(0);
    await copyAll(page, editor);

    // Delete + undo likewise.
    await editor.locator('p').first().click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Delete');
    await expect.poll(async () => (await editor.innerText()).trim(), { timeout: 20_000 }).toBe('');
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => page.locator('.gumply-window-placeholder').count(), { timeout: 30_000 }).toBeGreaterThan(0);
    await copyAll(page, editor);
  });

  test('drag-selection that scrolls past the window copies the exact range', async ({ page, vault }) => {
    test.setTimeout(240_000);
    await openHuge(page, vault);
    const editor = page.getByTestId('editor-content');
    const first = editor.locator('p').first();
    const box = await first.boundingBox();
    expect(box).not.toBeNull();

    await page.mouse.move(box!.x + 1, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.mouse.wheel(0, 24_000);

    const visibleTarget = () => page.evaluate(() => {
      const root = document.querySelector('[data-testid="editor-content"]');
      if (!root) return null;
      for (const child of Array.from(root.children)) {
        const el = child as HTMLElement;
        if (el.classList.contains('gumply-window-placeholder')) continue;
        const rect = el.getBoundingClientRect();
        if (rect.top < 40 || rect.bottom > window.innerHeight - 40) continue;
        const match = el.textContent?.match(/^Paragraph (\d+)$/);
        if (match && Number(match[1]) > 50) return { x: rect.right - 1, y: rect.top + rect.height / 2, index: Number(match[1]) };
      }
      return null;
    });
    await expect.poll(visibleTarget, { timeout: 30_000 }).not.toBeNull();
    const point = await visibleTarget();
    expect(point).not.toBeNull();
    await page.mouse.move(point!.x, point!.y, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.press('ControlOrMeta+c');
    const expected = Array.from({ length: point!.index + 1 }, (_, i) => `Paragraph ${i}`).join('\n\n');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 20_000 }).toBe(expected);
  });

  test('scroll anchoring keeps the caret block steady when the window moves', async ({ page, vault }) => {
    test.setTimeout(240_000);
    await openHuge(page, vault);
    const editor = page.getByTestId('editor-content');
    await editor.locator('p').first().click();
    await page.keyboard.press('End');
    const read = () => page.evaluate(() => {
      const root = document.querySelector('[data-testid="editor-content"]');
      if (!root) return null;
      let scroller: HTMLElement | null = root.parentElement;
      while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
      const p0 = Array.from(root.children).find((el) => el.textContent === 'Paragraph 0');
      if (!p0) return null;
      return {
        top: p0.getBoundingClientRect().top,
        scrollTop: scroller ? scroller.scrollTop : window.scrollY,
        placeholders: root.querySelectorAll('.gumply-window-placeholder').length,
      };
    });
    const before = await read();
    expect(before).not.toBeNull();
    await page.mouse.wheel(0, 8000);
    await expect.poll(async () => (await read())?.scrollTop ?? 0, { timeout: 20_000 }).toBeGreaterThan(before!.scrollTop + 5000);
    await page.waitForTimeout(300);
    const after = await read();
    expect(after).not.toBeNull();
    expect(after!.placeholders).toBeGreaterThan(0);
    // The caret block's viewport position moved by exactly the scroll amount (no jump when the
    // window swapped blocks above it); it stayed real because the caret pins it.
    const moved = after!.scrollTop - before!.scrollTop;
    expect(Math.abs(after!.top - (before!.top - moved))).toBeLessThanOrEqual(4);
    await expect(editor.locator('p').first()).toHaveText('Paragraph 0');
  });

  test('IME composition keeps the window still and the composed text lands', async ({ page, vault }) => {
    test.setTimeout(240_000);
    await openHuge(page, vault);
    const editor = page.getByTestId('editor-content');
    const target = editor.locator('p:not(.gumply-window-placeholder)').filter({ hasText: /^Paragraph \d+$/ }).first();
    await target.click();
    await page.keyboard.press('End');

    const windowRange = () => page.evaluate(() => {
      const root = document.querySelector('[data-testid="editor-content"]');
      if (!root) return null;
      const kids = Array.from(root.children);
      const real = kids
        .map((el, i) => (el.classList.contains('gumply-window-placeholder') ? -1 : i))
        .filter((i) => i >= 0);
      return { first: real[0] ?? -1, last: real.at(-1) ?? -1, count: kids.length };
    });
    const before = await windowRange();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: 'かな', selectionStart: 2, selectionEnd: 2 });
    await page.waitForTimeout(200);
    await page.mouse.wheel(0, 3000);
    await page.waitForTimeout(400);
    expect(await windowRange()).toEqual(before);
    await cdp.send('Input.insertText', { text: 'かな' });
    await expect.poll(() => page.evaluate(() => {
      const root = document.querySelector('[data-testid="editor-content"]');
      return Array.from(root?.querySelectorAll('p') ?? []).some((p) => p.textContent?.includes('かな'));
    }), { timeout: 10_000 }).toBe(true);
  });
});
