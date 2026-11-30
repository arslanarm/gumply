import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #zvhhn84v: code blocks with a language picker, Copy and lazy syntax
 * highlighting. The language lives on the Markdown fence.
 */

async function waitSaved(page: Page) {
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', {
    timeout: 10_000,
  });
}

const fileOf = (id: string) => fs.readFile(path.join(E2E_VAULT, `${id}.md`), 'utf8');

test('the picker sets the language: fence on disk, highlighted after reload', async ({ page, vault }) => {
  const [doc] = await vault.seed([
    { title: 'Snippets', content: 'Intro\n\n```\nconst answer: number = 42;\n```' },
  ]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  await expect(block).toContainText('const answer');
  const button = block.getByTestId('code-language-button');
  await expect(button).toHaveText('Plain text');
  // Plain text is never highlighted.
  await expect(block.locator('[class*="hljs-"]')).toHaveCount(0);

  await button.click();
  await expect(page.getByTestId('code-language-search')).toBeFocused();
  await page.keyboard.type('typescr');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-language-picker')).toHaveCount(0);
  await expect(button).toHaveText('TypeScript');
  await expect(block.locator('.hljs-keyword').first()).toHaveText('const');
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toMatch(/\n```ts\nconst answer: number = 42;\n```\n$/);

  await page.reload();
  await expect(page.getByTestId('code-language-button')).toHaveText('TypeScript');
  await expect(page.getByTestId('code-block').locator('.hljs-keyword').first()).toHaveText('const');
  await expect(page.getByTestId('code-block').locator('.hljs-number')).toHaveText('42');
});

test('typing ``` then a language name and Enter sets the language', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Typed fence', content: 'Start' }]);
  await page.goto(`/#/${doc!.id}`);
  await page.getByTestId('editor-content').getByText('Start').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('```');
  // The block exists at once (nothing typed after ``` is eaten).
  await expect(page.getByTestId('code-block')).toHaveCount(1);
  await page.keyboard.type('python');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-language-button')).toHaveText('Python');
  await page.keyboard.type('def hi():');
  await page.keyboard.press('Enter');
  await page.keyboard.type('    return 1');
  await expect(page.getByTestId('code-block').locator('.hljs-keyword').first()).toHaveText('def');
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toMatch(/Start\n\n```python\ndef hi\(\):\n {4}return 1\n```\n$/);
});

test('Ctrl+Z right after a typed language brings the word back as code', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Make', content: 'Start' }]);
  await page.goto(`/#/${doc!.id}`);
  await page.getByTestId('editor-content').getByText('Start').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('```');
  await page.keyboard.type('make');
  await page.keyboard.press('Enter');
  // The swap is visible at once.
  await expect(page.getByTestId('code-language-button')).toHaveText('Makefile');
  await expect(page.getByTestId('code-block')).toHaveText(/^Makefile\s*Copy\s*$/);

  await page.keyboard.press('ControlOrMeta+z');
  await expect(page.getByTestId('code-language-button')).toHaveText('Plain text');
  await expect(page.getByTestId('code-block').locator('code')).toHaveText('make');
  await page.keyboard.press('End');
  await page.keyboard.type(' install');
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toMatch(/Start\n\n```\nmake install\n```\n$/);
});

test('a "python" line in an existing code block stays code', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Not a fence', content: '```\nfirst\n```' }]);
  await page.goto(`/#/${doc!.id}`);
  await page.getByTestId('code-block').getByText('first').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('python');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-language-button')).toHaveText('Plain text');
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toMatch(/```\nfirst\npython\n```/);
});

test('unknown languages from other apps are kept as written and shown as plain text', async ({
  page,
  vault,
}) => {
  const original = 'Top\n\n```dataviewjs title="x"\nconst pages = dv.pages();\n```';
  const [doc] = await vault.seed([{ title: 'Imported', content: original }]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  // The label shows the fence as written.
  await expect(block.getByTestId('code-language-button')).toHaveText('dataviewjs title="x"');
  await expect(block.locator('[class*="hljs-"]')).toHaveCount(0);

  // Edit elsewhere: the fence (with its extra words) is written back as is.
  await page.getByTestId('editor-content').getByText('Top').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' edited');
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toMatch(/Top edited\n\n```dataviewjs title="x"\nconst pages = dv\.pages\(\);\n```\n$/);
});

test('Copy puts the code on the clipboard; Escape closes the picker back into the code', async ({
  page,
  context,
  vault,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const [doc] = await vault.seed([{ title: 'Copyable', content: '```json\n{ "a": 1 }\n```' }]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  await block.hover();
  await block.getByTestId('code-copy').click();
  await expect(block.getByTestId('code-copy')).toHaveText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('{ "a": 1 }');

  await block.getByTestId('code-language-button').click();
  await expect(page.getByTestId('code-language-picker')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('code-language-picker')).toHaveCount(0);
  await expect(page.locator('.ProseMirror')).toBeFocused();
  await expect(block.getByTestId('code-language-button')).toHaveText('JSON');
});

test('Tab / Shift+Tab indent inside code, Enter keeps the indent, focus never leaves (#zyyce7rj)', async ({
  page,
  vault,
}) => {
  // @opus-hunter's cb2.mjs flow.
  const [doc] = await vault.seed([{ title: 'Indent', content: 'Start' }]);
  await page.goto(`/#/${doc!.id}`);
  await page.getByTestId('editor-content').getByText('Start').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('```');
  await page.keyboard.type('def f():');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.locator('.ProseMirror')).toBeFocused();
  await page.keyboard.type('if x:');
  await page.keyboard.press('Enter'); // keeps 4 spaces
  await page.keyboard.press('Tab');
  await page.keyboard.type('return 1');
  await page.keyboard.press('Enter'); // keeps 8 spaces
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.type('print(f())');
  await expect(page.locator('.ProseMirror')).toBeFocused();
  await expect(page.getByTestId('code-language-picker')).toHaveCount(0);
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toMatch(
    /Start\n\n```\ndef f\(\):\n {4}if x:\n {8}return 1\nprint\(f\(\)\)\n```\n$/,
  );

  // Enter ×3 still leaves the block; Esc reaches the language button on purpose.
  await page.getByTestId('code-block').getByText('print(f())').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('code-language-button')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-language-search')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.ProseMirror')).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('After the code');
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toMatch(/\n```\n\nAfter the code\n$/);
});

test('ArrowDown at the end of the last code block makes a paragraph below (#jnk3tsbw)', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Down out', content: '```js\nconst x = 1;\n```' }]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  await expect(block).toContainText('const x = 1;');
  await block.getByText('const x = 1;').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.type('below');
  await expect(page.getByTestId('editor-content').locator('p').last()).toHaveText('below');
  await expect(block).toContainText('const x = 1;');
});

test('ArrowRight at the end of the last code block makes a paragraph below (#jnk3tsbw)', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Right out', content: '```js\nconst x = 1;\n```' }]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  await expect(block).toContainText('const x = 1;');
  await block.getByText('const x = 1;').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('right');
  await expect(page.getByTestId('editor-content').locator('p').last()).toHaveText('right');
  await expect(block).toContainText('const x = 1;');
});

test('ArrowRight at the end of a mermaid source stays in the block (#jnk3tsbw)', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Mermaid right', content: '```mermaid\nflowchart LR\n  A --> B\n```' }]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  await expect(block.getByTestId('mermaid-diagram').locator('svg')).toBeVisible({ timeout: 10_000 });
  await block.getByTestId('mermaid-diagram').click();
  const pre = block.locator('pre');
  await expect(pre).toBeVisible();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('%%x');
  await expect(pre).toContainText('%%x');
  await expect(page.getByTestId('editor-content').locator('p')).toHaveCount(0);
});

test('ArrowRight at the end of a code block inside a callout moves on after it (#jnk3tsbw)', async ({ page, vault }) => {
  const content = '> [!example] With code\n> ```js\n> const x = 1;\n> ```\n\nNext';
  const [doc] = await vault.seed([{ title: 'Callout code', content }]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  await expect(block).toContainText('const x = 1;');
  await block.getByText('const x = 1;').click();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('x');
  await expect(page.getByTestId('callout')).toContainText('const x = 1;');
  // No empty paragraph was made inside the callout; the native move reached "Next".
  await expect(page.getByTestId('callout').locator('p')).toHaveCount(0);
  await expect(page.getByTestId('editor-content')).toContainText('xNext');
});

test('ArrowRight inside a code line moves one character and does not leave (#jnk3tsbw)', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Mid code', content: '```js\nconst x = 1;\n```' }]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  await expect(block).toContainText('const x = 1;');
  await block.getByText('const x = 1;').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('Z');
  await expect(block).toContainText('cZonst x = 1;');
  await expect(page.getByTestId('editor-content').locator('p')).toHaveCount(0);
});

test('ArrowRight with a selection at the end collapses it and does not leave (#jnk3tsbw)', async ({ page, vault }) => {
  const [doc] = await vault.seed([{ title: 'Selected end', content: '```js\nconst x = 1;\n```' }]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  await expect(block).toContainText('const x = 1;');
  await block.getByText('const x = 1;').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('x');
  await expect(block).toContainText('const x = 1;x');
  await expect(page.getByTestId('editor-content').locator('p')).toHaveCount(0);
});

test('Escape focuses the language button visibly, and a printable key goes back into the code at the caret (report/hunt-1-0-a finding 2)', async ({ page, vault }) => {
  const [doc] = await vault.seed([
    { title: 'Escape code', content: '```js\nconst a = 1;\n```\n\nAfter.' },
  ]);
  await page.goto(`/#/${doc!.id}`);
  const block = page.getByTestId('code-block');
  await block.getByText('const a = 1;').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Escape');

  // The button has the focus and shows a ring (it used to be invisible).
  const button = page.getByTestId('code-language-button');
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS('outline-style', 'solid');
  await expect(button).toHaveCSS('outline-width', '2px');

  // Typing goes back into the code at the caret instead of being dropped.
  await page.keyboard.type('ZZZ');
  await expect(page.locator('.ProseMirror')).toBeFocused();
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toContain('const a = 1;ZZZ');
  // Enter still opens the picker from the button.
  await page.getByTestId('code-block').getByText('const a = 1;ZZZ').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Escape');
  await expect(button).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('code-language-search')).toBeFocused();

  // Backspace on the focused button goes back to the code too (the likely next key).
  await page.keyboard.press('Escape');
  await block.getByText('const a = 1;ZZZ').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Escape');
  await expect(button).toBeFocused();
  await page.keyboard.press('Backspace');
  await expect(page.locator('.ProseMirror')).toBeFocused();
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toContain('const a = 1;ZZ\n');

  // Backspace at the very start of the block goes through the editor's keymap and
  // doesn't break the block (it must not delete into the document structure).
  const beforeStart = await fileOf(doc!.id);
  await block.getByText('const a = 1;ZZ').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('Escape');
  await expect(button).toBeFocused();
  await page.keyboard.press('Backspace');
  await expect(page.getByTestId('code-block')).toHaveCount(1);
  await expect(page.getByTestId('code-language-button')).toBeVisible();
  await waitSaved(page);
  expect(await fileOf(doc!.id)).toBe(beforeStart);
});
