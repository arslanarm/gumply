import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #tzw8mjnd (P2): a mark covering only punctuation right after a word (`word?`) cannot be written
 * as a valid delimiter pair. tiptap-markdown's trim dropped the word's text and left a lone
 * delimiter; Gumply now drops the mark and keeps the typed bytes. A code span's backticks are
 * flanking-free, so code still writes `` `?` ``.
 */

const file = () => path.join(E2E_VAULT, 'Marks.md');

async function open(page: Page, request: Parameters<typeof api.listPages>[0], text: string) {
  await fs.writeFile(file(), text);
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Marks');
  await page.goto('/#/Marks');
  await expect(page.getByTestId('editor-content')).toBeVisible();
}

async function saved(page: Page) {
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
}

async function selectQuestion(page: Page) {
  const body = page.getByTestId('editor-content');
  await body.getByText('word?', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+ArrowLeft');
}

const MARKS: Array<[string, string]> = [
  ['bold', 'word?\n'],
  ['italic', 'word?\n'],
  ['strike', 'word?\n'],
  ['code', 'word`?`\n'],
  ['highlight', 'word?\n'],
  ['spoiler', 'word?\n'],
];

test.describe('a mark on punctuation alone never writes a lone delimiter', () => {
  for (const [name, expected] of MARKS) {
    test(`${name} on ? after a word`, async ({ page, request, vault }) => {
      void vault;
      await open(page, request, 'word?\n');
      await selectQuestion(page);
      const button = page.getByTestId(`format-${name}`);
      await expect(button).toBeVisible();
      await button.click();
      // A dropped mark makes the serialized text identical, so autosave may not write at all;
      // poll the file (code changes it to `?`).
      await expect.poll(() => fs.readFile(file(), 'utf8')).toBe(expected);
      // Reload: the bytes are stable (no literal delimiter appears).
      await page.reload();
      await expect(page.getByTestId('editor-content')).toContainText('word?');
      expect(await fs.readFile(file(), 'utf8')).toBe(expected);
    });
  }
});

test('typing at the end of a spoiler starts plain text (#tzw8mjnd P3)', async ({ page, request, vault }) => {
  void vault;
  await open(page, request, 'Intro ||hidden||\n');
  await page.getByTestId('editor-content').getByText('hidden', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type('x');
  await saved(page);
  expect(await fs.readFile(file(), 'utf8')).toBe('Intro ||hidden||x\n');
});
