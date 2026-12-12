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
