import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * report/editor-hunt-2026-11, items 5 and 8 (#ayhp9zdh):
 * - ``` then Enter must not leave an empty first line in the code block;
 * - a pasted Markdown to-do list must keep one space after the check.
 */

async function waitSaved(page: Page) {
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', {
    timeout: 10_000,
  });
}

async function pasteMarkdown(page: Page, text: string) {
  await page.evaluate((value) => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    document
      .querySelector('.ProseMirror')!
      .dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

test('``` + Enter leaves no empty first line in a code block', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Fence Enter', content: 'Intro' }]);
  await page.goto(`/#/${doc!.id}`);
  const body = page.getByTestId('editor-content');
  await body.getByText('Intro', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');

  await page.keyboard.type('```');
  await expect(page.getByTestId('code-block')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await page.keyboard.type('npm run trip');
  await waitSaved(page);

  expect((await api.getPage(page.request, doc!.id)).content).toBe('Intro\n\n```\nnpm run trip\n```');
});

test('``` + space + js + Enter still makes a js code block', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Fence Language', content: 'Intro' }]);
  await page.goto(`/#/${doc!.id}`);
  const body = page.getByTestId('editor-content');
  await body.getByText('Intro', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');

  await page.keyboard.type('```');
  await page.keyboard.type(' js');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-language-button')).toHaveText('JavaScript');
  await page.keyboard.type('console.log(1)');
  await waitSaved(page);

  expect((await api.getPage(page.request, doc!.id)).content).toBe(
    'Intro\n\n```js\nconsole.log(1)\n```',
  );
});

test('a pasted to-do list keeps one space after the check', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Paste Tasks', content: 'Intro' }]);
  await page.goto(`/#/${doc!.id}`);
  const body = page.getByTestId('editor-content');
  await body.getByText('Intro', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');

  await pasteMarkdown(page, '- [ ] one\n- [x] two');
  await waitSaved(page);

  expect((await api.getPage(page.request, doc!.id)).content).toBe(
    'Intro\n\n- [ ] one\n- [x] two',
  );
});

test('an untouched task list is saved byte-for-byte', async ({ page, request, vault }) => {
  void vault;
  const original = 'Target paragraph.\n\n- [ ] one\n- [x] two\n';
  const file = path.join(E2E_VAULT, 'Task Round-trip.md');
  await fs.writeFile(file, original);
  await expect
    .poll(async () => (await api.listPages(request)).map((meta) => meta.id))
    .toContain('Task Round-trip');
  await page.goto('/#/Task Round-trip');

  const body = page.getByTestId('editor-content');
  await body.getByText('Target paragraph.', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' X');
  await waitSaved(page);

  expect(await fs.readFile(file, 'utf8')).toBe(
    original.replace('Target paragraph.', 'Target paragraph. X'),
  );
});
