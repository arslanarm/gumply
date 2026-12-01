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

const UNPAIRABLE: Array<[string, string, number, string, string, number?]> = [
  ['ellipsis with a spoiler', 'word…\n', 1, 'spoiler', 'word…\n'],
  ['em dash with bold', 'word—\n', 1, 'bold', 'word—\n'],
  ['Russian closing quote with a spoiler', '«цитата»\n', 1, 'spoiler', '«цитата»\n'],
  ['euro sign with italic', 'price5€\n', 1, 'italic', 'price5€\n'],
  ['emoji with a spoiler (surrogate pair stays whole)', 'word😀\n', 1, 'spoiler', 'word😀\n'],
  ['a run of punctuation with a spoiler', 'word?!\n', 2, 'spoiler', 'word?!\n'],
  ['bold ending on an emoji before a word', 'say hi😀x\n', 3, 'bold', 'say hi😀x\n', 1],
  ['spoiler ending on an emoji before a word', 'say hi😀x\n', 3, 'spoiler', 'say hi😀x\n', 1],
  ['bold on an emoji before a word', 'say 😀x\n', 1, 'bold', 'say 😀x\n', 1],
  ['spoiler after a combining mark', 'cafe\u0301😀\n', 1, 'spoiler', 'cafe\u0301😀\n'],
  ['bold after a Devanagari vowel sign', 'नमस्ते?\n', 1, 'bold', 'नमस्ते?\n'],
  ['bold after a zero-width joiner', 'x\u200d?\n', 1, 'bold', 'x\u200d?\n'],
  ['bold after a zero-width no-break space', 'a\uFEFF😀\n', 1, 'bold', 'a\uFEFF😀\n'],
];

test.describe('a mark on Unicode punctuation, a symbol or an emoji never writes a lone delimiter', () => {
  for (const [name, source, presses, mark, expected, leftBefore = 0] of UNPAIRABLE) {
    test(name, async ({ page, request, vault }) => {
      void vault;
      await open(page, request, source);
      const body = page.getByTestId('editor-content');
      await body.locator('p').first().click();
      await page.keyboard.press('End');
      for (let i = 0; i < leftBefore; i += 1) await page.keyboard.press('ArrowLeft');
      for (let i = 0; i < presses; i += 1) await page.keyboard.press('Shift+ArrowLeft');
      const button = page.getByTestId(`format-${mark}`);
      await expect(button).toBeVisible();
      await button.click();
      // The dropped mark serializes to the same text, so autosave may not write; the emoji case
      // must keep the exact bytes after a reload.
      await expect.poll(() => fs.readFile(file(), 'utf8')).toBe(expected);
      await page.reload();
      await expect(body).toBeVisible();
      expect(await fs.readFile(file(), 'utf8')).toBe(expected);
      if (name.startsWith('emoji')) await expect(body).toContainText('😀');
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
