import type { Page } from '@playwright/test';
import { test, expect, type Vault } from './fixtures';
import { expectPageTitle } from './support/ui';

/**
 * #gdk8rv3n: the `/` menu in sections (Basic blocks, Lists, Media, Embeds, Boards and databases,
 * Advanced), Notion-like: a title per section, an icon, a name and a line, and the markdown
 * shortcut where there is one.
 */
async function openPage(page: Page, vault: Vault, title: string, content = '') {
  await vault.seed([{ title, content }]);
  await page.goto(`/#/${encodeURIComponent(title)}`);
  await expectPageTitle(page, title);
  const body = page.getByTestId('editor-content');
  await body.click();
  return body;
}

const active = (page: Page) => page.getByTestId('slash-menu').locator('[role="option"][aria-selected="true"]');

test('the slash menu shows its sections, and the keys move across them', async ({ page, vault }) => {
  const body = await openPage(page, vault, 'Slash sections');
  await page.keyboard.type('/');
  const menu = page.getByTestId('slash-menu');
  await expect(menu).toBeVisible();

  // Every section, in order, each with its title.
  const groups = menu.locator('[data-testid^="slash-menu-group-"][role="group"]');
  await expect(groups).toHaveCount(6);
  expect(await groups.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid')))).toEqual([
    'slash-menu-group-basic',
    'slash-menu-group-lists',
    'slash-menu-group-media',
    'slash-menu-group-embeds',
    'slash-menu-group-boards',
    'slash-menu-group-advanced',
  ]);
  await expect(page.getByTestId('slash-menu-group-basic')).toContainText('Basic blocks');
  await expect(page.getByTestId('slash-menu-group-lists')).toContainText('Lists');
  // A row: name, line, and the markdown that makes it.
  await expect(page.getByTestId('slash-menu-item-heading-2')).toContainText('Heading 2');
  await expect(page.getByTestId('slash-menu-shortcut-heading-2')).toHaveText('##');

  // The first block is highlighted; down from a section's last block is the next section's first.
  await expect(active(page)).toHaveAttribute('data-testid', 'slash-menu-item-text');
  for (let step = 0; step < 10; step += 1) await page.keyboard.press('ArrowDown');
  await expect(active(page)).toHaveAttribute('data-testid', 'slash-menu-item-divider');
  await page.keyboard.press('ArrowDown');
  await expect(active(page)).toHaveAttribute('data-testid', 'slash-menu-item-bullet-list');
  // Its section's title scrolled in with it.
  await expect(page.getByTestId('slash-menu-group-lists').locator('.slash-menu-group-title')).toBeInViewport();
  await page.keyboard.press('ArrowUp');
  await expect(active(page)).toHaveAttribute('data-testid', 'slash-menu-item-divider');
  // Up from the very first wraps to the last.
  for (let step = 0; step < 10; step += 1) await page.keyboard.press('ArrowUp');
  await expect(active(page)).toHaveAttribute('data-testid', 'slash-menu-item-text');
  await page.keyboard.press('ArrowUp');
  await expect(active(page)).toHaveAttribute('data-testid', 'slash-menu-item-page-template');
  await expect(page.getByTestId('slash-menu-item-page-template')).toBeInViewport();

  // The mouse and the keyboard move one highlight.
  const todo = page.getByTestId('slash-menu-item-todo');
  await todo.scrollIntoViewIfNeeded();
  const box = (await todo.boundingBox())!;
  await page.mouse.move(box.x + 10, box.y + box.height / 2);
  await page.mouse.move(box.x + 20, box.y + box.height / 2);
  await expect(active(page)).toHaveAttribute('data-testid', 'slash-menu-item-todo');
  await page.keyboard.press('ArrowDown');
  await expect(active(page)).toHaveAttribute('data-testid', 'slash-menu-item-toggle');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(body.locator('ul')).toHaveCount(0);
});

test('typing filters across the sections, hides empty ones, and highlights the best match', async ({ page, vault }) => {
  const body = await openPage(page, vault, 'Slash filter');
  await page.keyboard.type('/board');
  const menu = page.getByTestId('slash-menu');
  // "board" is in Embeds and in Boards and databases; the other sections hide.
  await expect(page.getByTestId('slash-menu-group-embeds')).toBeVisible();
  await expect(page.getByTestId('slash-menu-group-boards')).toBeVisible();
  await expect(menu.locator('[role="group"]')).toHaveCount(2);
  // "Board from template" starts with it: highlighted, though another block comes first.
  await expect(active(page)).toHaveAttribute('data-testid', 'slash-menu-item-board-template');

  // A query in one section shows only that one, and Enter makes the block.
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await page.keyboard.press('Enter');
  await page.keyboard.type('/quo');
  await expect(menu.locator('[role="group"]')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(body.locator('blockquote')).toBeVisible();
});

test('near the bottom of the window the slash menu opens above the line', async ({ page, vault }) => {
  const filler = Array.from({ length: 60 }, (_, index) => `Line ${index}`).join('\n\n');
  const body = await openPage(page, vault, 'Slash low', `${filler}\n`);
  await page.setViewportSize({ width: 1200, height: 700 });
  // Open it on a line near the bottom of the window.
  const low = body.locator('p').filter({ hasText: /^Line \d+$/ }).last();
  await low.scrollIntoViewIfNeeded();
  const lines = body.locator('p');
  let target = low;
  for (let index = (await lines.count()) - 1; index >= 0; index -= 1) {
    const box = await lines.nth(index).boundingBox();
    if (box && box.y > 520 && box.y < 660) {
      target = lines.nth(index);
      break;
    }
  }
  await target.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  const menu = page.getByTestId('slash-menu');
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute('data-placement', 'above');
  const menuBox = (await menu.boundingBox())!;
  const caret = await page.evaluate(() => window.getSelection()!.getRangeAt(0).getBoundingClientRect().top);
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(caret + 1);
  expect(menuBox.y).toBeGreaterThanOrEqual(0);

  // Higher up it opens below, as before.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Backspace');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Home' : 'Control+Home');
  // An empty line at the top of the page.
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.type('/');
  await expect(menu).toHaveAttribute('data-placement', 'below');
});

test('on the first line, ↑ in an open menu moves in the menu, not to the title', async ({ page, vault }) => {
  await vault.seed([{ title: 'Other page' }]);
  const body = await openPage(page, vault, 'Menus up top');
  const editor = page.getByTestId('editor').locator('.ProseMirror');
  for (const [trigger, menuId] of [['/', 'slash-menu'], ['[[', 'link-menu']] as const) {
    await page.keyboard.type(trigger);
    const menu = page.getByTestId(menuId);
    await expect(menu).toBeVisible();
    const selected = menu.locator('[role="option"][aria-selected="true"]');
    const first = await selected.getAttribute('id');
    await page.keyboard.press('ArrowDown');
    await expect(selected).not.toHaveAttribute('id', first!);
    await page.keyboard.press('ArrowUp');
    await expect(selected).toHaveAttribute('id', first!);
    await expect(editor).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    for (let index = 0; index < trigger.length; index += 1) await page.keyboard.press('Backspace');
  }
  // With no menu open, ↑ on the first line still goes to the title.
  await page.keyboard.press('ArrowUp');
  await expect(page.getByTestId('page-title-input')).toBeFocused();
  await expect(body).toBeVisible();
});
