import fs from 'node:fs/promises';
import path from 'node:path';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #x6p477n2: Tab and Shift+Tab never take focus out of the page body. They used to fall through
 * to the browser outside lists, code and tables: focus went to "Add property", then to the "…"
 * menu, so the text typed next made properties and two spaces opened the menu on Delete and
 * trashed the page (on every synced device).
 */
test('Shift+Tab twice in a plain paragraph, then typing with spaces, keeps the page and the text', async ({ page, vault, request }) => {
  const [note] = await vault.seed([{ title: 'Keep me', content: 'A plain paragraph.\n\nNext paragraph.\n' }]);
  await page.goto(`/#/${note!.id}`);
  const body = page.getByTestId('editor-content');
  await body.getByText('A plain paragraph.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.type(' so I keep typing', { delay: 10 });
  await page.keyboard.press('Tab');
  await page.keyboard.type(' and more', { delay: 10 });

  await expect(body).toContainText('A plain paragraph. so I keep typing and more');
  expect(await page.evaluate(() => !!document.activeElement?.closest('.ProseMirror'))).toBe(true);
  await expect(page.getByTestId('page-more-menu')).toBeHidden();
  await expect.poll(async () => (await api.getPage(request, note!.id)).content).toContain('A plain paragraph. so I keep typing and more');
  // Still there, and no property was made from the typed words.
  const saved = await fs.readFile(path.join(E2E_VAULT, 'Keep me.md'), 'utf8');
  expect(saved).not.toMatch(/^(so|and)\b/m);
  expect(await fs.readFile(path.join(E2E_VAULT, '.gumply', 'delete-log.jsonl'), 'utf8').catch(() => '')).not.toContain('Keep me');
});

test("Shift+Tab in a table's first cell and Tab in a heading stay in the page", async ({ page, vault }) => {
  const [note] = await vault.seed([{ title: 'Tab spots', content: '# Heading\n\n| a | b |\n| - | - |\n| 1 | 2 |\n' }]);
  await page.goto(`/#/${note!.id}`);
  const body = page.getByTestId('editor-content');
  await body.locator('td, th').first().click();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.type('!');
  await expect(body.locator('th, td').first()).toHaveText('a!');
  await body.getByText('Heading').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  await page.keyboard.type(' still here');
  await expect(body.getByRole('heading', { name: 'Heading still here' })).toBeVisible();
  expect(await page.evaluate(() => !!document.activeElement?.closest('.ProseMirror'))).toBe(true);
});

const focusInEditor = (page: import('@playwright/test').Page) =>
  page.evaluate(() => !!document.activeElement?.closest('.ProseMirror'));

test('Esc leaves the editor, and Tab then moves through the app instead of the text', async ({ page, vault, request }) => {
  const [note] = await vault.seed([{ title: 'Esc out', content: 'Body text.\n' }]);
  await page.goto(`/#/${note!.id}`);
  const body = page.getByTestId('editor-content');
  await body.getByText('Body text.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Escape');
  await expect.poll(() => focusInEditor(page)).toBe(false);
  await page.keyboard.press('Tab');
  // On to the next control after the page body in the app's order: the ink toolbar's Pen,
  // which sits after the text on purpose; Tab goes on from there.
  await expect(page.getByTestId('page-ink-pen')).toBeFocused();
  await expect(body).toHaveText('Body text.');
  expect((await api.getPage(request, note!.id)).content.trim()).toBe('Body text.');
});

test('Esc that closes the "/" menu or the selection toolbar stays in the text', async ({ page, vault }) => {
  const [note] = await vault.seed([{ title: 'Esc menus', content: 'Some words here.\n' }]);
  await page.goto(`/#/${note!.id}`);
  const body = page.getByTestId('editor-content');
  await body.getByText('Some words here.').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  const slash = page.getByTestId('slash-menu');
  await expect(slash).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(slash).toBeHidden();
  expect(await focusInEditor(page)).toBe(true);
  await page.keyboard.type('x');
  await expect(body).toContainText('/x');

  await body.getByText('Some words here.').dblclick();
  const toolbar = page.getByTestId('selection-toolbar');
  await expect(toolbar).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(toolbar).toBeHidden();
  expect(await focusInEditor(page)).toBe(true);
});

test('the "…" menu opened from the keyboard, then Space and Enter at once, does not delete the page', async ({ page, vault, request }) => {
  const [note] = await vault.seed([{ title: 'Menu keys keep', content: 'Body.\n' }]);
  await page.goto(`/#/${note!.id}`);
  await expect(page.getByTestId('editor-content')).toContainText('Body.');
  await page.getByTestId('page-more-button').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('undo-toast')).toHaveCount(0);
  await expect(page.getByTestId(`page-item-${note!.id}`)).toBeVisible();
  expect((await api.getPage(request, note!.id)).content.trim()).toBe('Body.');
  await fs.access(path.join(E2E_VAULT, 'Menu keys keep.md'));
  expect(await fs.readFile(path.join(E2E_VAULT, '.gumply', 'delete-log.jsonl'), 'utf8').catch(() => '')).not.toContain('Menu keys keep');
});

test('a board, whose "…" menu has only Delete, opens it on the list: Space and Enter keep the board, End reaches Delete', async ({ page, request }) => {
  const created = await request.post('/api/boards', { data: { title: 'Board keeps' } });
  expect(created.status()).toBe(201);
  const { meta } = (await created.json()) as { meta: { id: string } };
  await page.goto(`/#/${meta.id.split('/').map(encodeURIComponent).join('/')}`);
  await expect(page.getByTestId('board-page')).toBeVisible();
  const menu = page.getByTestId('page-more-menu');
  const remove = page.getByTestId('delete-page-button-page');
  await page.getByTestId('page-more-button').focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveCount(1);
  await expect(menu).toBeFocused();
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('undo-toast')).toHaveCount(0);
  expect((await request.get(`/api/boards/${encodeURIComponent(meta.id)}`)).ok()).toBe(true);
  await page.keyboard.press('End');
  await expect(remove).toBeFocused();
});
