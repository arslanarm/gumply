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
