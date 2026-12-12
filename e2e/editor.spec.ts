import type { Page } from '@playwright/test';
import { test, expect, type Vault } from './fixtures';
import { API_URL } from './support/env';
import { expectPageTitle } from './support/ui';

/** Cmd on macOS, Ctrl elsewhere — the app accepts both. */
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

/** Seed one page and open it, returning the editor body locator. */
async function openPage(page: Page, vault: Vault, title: string, content = '') {
  const [seeded] = await vault.seed([{ title, content }]);
  await page.goto('/');
  await expectPageTitle(page, title);
  const body = page.getByTestId('editor-content');
  await body.click();
  return { seeded, body };
}

/**
 * Flow B (editor) — see wiki `spec/e2e-tests`.
 * Markdown shortcuts, the `/` menu, the empty-body placeholder and the
 * markdown round-trip to disk.
 */
test.describe('editor', () => {
  test('shows the exact empty-body placeholder and hides it on the first keystroke', async ({
    page,
    vault,
  }) => {
    const { body } = await openPage(page, vault, 'Placeholder page');

    const placeholder = body.locator('[data-placeholder]');
    await expect(placeholder).toHaveCount(1);
    await expect(placeholder).toHaveAttribute('data-placeholder', "Type '/' for commands…");
    // Body only, never in the title.
    await expect(page.getByTestId('page-title')).toHaveText('Placeholder page');

    await body.click();
    await page.keyboard.type('x');
    await expect(body.locator('[data-placeholder]')).toHaveCount(0);
  });

  test('empty headings show their level as the placeholder', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Heading placeholder');

    await page.keyboard.type('# ');
    const heading = body.locator('h1');
    await expect(heading).toHaveAttribute('data-placeholder', 'Heading 1');

    await page.keyboard.type('Title');
    await expect(heading).not.toHaveAttribute('data-placeholder', 'Heading 1');
  });

  test('# creates a heading', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Heading shortcut');

    await page.keyboard.type('# Big heading');
    await expect(body.locator('h1')).toHaveText('Big heading');
  });

  test('- creates a bullet list', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Bullet shortcut');

    await page.keyboard.type('- first item');
    await expect(body.locator('ul li')).toHaveText('first item');
  });

  test('1. creates an ordered list', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Ordered shortcut');

    await page.keyboard.type('1. first item');
    await expect(body.locator('ol li')).toHaveText('first item');
  });

  test('" creates a quote; > creates a toggle (Notion, D29)', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Quote shortcut');

    await page.keyboard.type('" quoted text');
    await expect(body.locator('blockquote')).toContainText('quoted text');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('> toggle title');
    await expect(body.getByTestId('callout')).toHaveAttribute('data-fold', '-');
    await expect(body.getByTestId('callout').locator('.callout-title')).toHaveText('toggle title');
  });

  test('``` creates a code block', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Code shortcut');

    await page.keyboard.type('```');
    await page.keyboard.type(' ');
    await page.keyboard.type('const answer = 42;');
    await expect(body.locator('pre')).toContainText('const answer = 42;');
  });

  test('- [ ] creates a to-do (#rsyu8ixx)', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Todo shortcut');

    await page.keyboard.type('- [ ] task');
    await expect(body.getByRole('checkbox')).toBeVisible();
    await expect(body.locator('li')).toContainText('task');
  });

  test('slash menu filters by keyword, inserts with Enter and closes on Esc', async ({
    page,
    vault,
  }) => {
    const { body } = await openPage(page, vault, 'Slash menu');

    await page.keyboard.type('/');
    const menu = page.getByTestId('slash-menu');
    await expect(menu).toBeVisible();
    await expect(page.getByTestId('slash-menu-item-heading-1')).toBeVisible();

    await page.keyboard.type('quo');
    await expect(page.getByTestId('slash-menu-item-quote')).toBeVisible();
    await expect(page.getByTestId('slash-menu-item-heading-1')).toHaveCount(0);

    await page.keyboard.press('Enter');
    await expect(menu).toHaveCount(0);
    await expect(body.locator('blockquote')).toBeVisible();

    // Esc closes the menu without inserting anything.
    await page.keyboard.press('Enter');
    await page.keyboard.type('/');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(body.locator('h1')).toHaveCount(0);
  });

  test('the slash menu filters across spaces, and a query with no match closes it (#vcbjketm)', async ({
    page,
    vault,
  }) => {
    await vault.seed([{ title: 'Slash spaces' }, { title: 'Roadmap', content: '## Goals\n\nShip it.\n' }]);
    await page.goto(`/#/${encodeURIComponent('Slash spaces')}`);
    await expectPageTitle(page, 'Slash spaces');
    const body = page.getByTestId('editor-content');
    await body.click();
    const menu = page.getByTestId('slash-menu');

    // A space inside the name keeps filtering, as in Notion.
    await page.keyboard.type('/page preview');
    await expect(page.getByTestId('slash-menu-item-page-preview')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(menu).toHaveCount(0);
    // It started the page-preview picker: a page, then a heading.
    await page.keyboard.type('Road');
    const links = page.getByTestId('link-menu');
    await links.getByText('Roadmap', { exact: true }).click();
    await links.getByText('Goals').click();
    await expect(page.getByTestId('page-embed')).toHaveAttribute('data-part', 'Goals');
    await expect(body).not.toContainText('/page preview');

    // Nothing matches: the menu closes instead of hanging open over the text.
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/');
    await expect(menu).toBeVisible();
    await page.keyboard.type('xyz');
    await expect(menu).toHaveCount(0);
    await page.keyboard.type(' qq');
    await expect(menu).toHaveCount(0);
    await expect(body).toContainText('/xyz qq');
    // The hidden suggestion doesn't swallow Enter: it makes a new paragraph.
    await page.keyboard.press('Enter');
    await page.keyboard.type('next');
    await expect(body.locator('p').last()).toHaveText('next');
  });

  test('a slash after a space in ordinary text stays prose (#vcbjketm)', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Prose slash');
    await page.keyboard.type('A / B');
    const menu = page.getByTestId('slash-menu');
    // A leading space is prose, not a query: no menu over "B".
    await expect(menu).toHaveCount(0);
    await page.keyboard.press('Enter');
    await page.keyboard.type('next');
    await expect(body.locator('p').last()).toHaveText('next');
    await expect(body).toContainText('A / B');
    await expect(body.locator('ul, ol')).toHaveCount(0);
  });

  test('Escape over prose is not taken by the hidden suggestion (#vcbjketm)', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Escape prose');
    const menu = page.getByTestId('slash-menu');
    await page.keyboard.type('A / B');
    await expect(menu).toHaveCount(0);
    // Escape goes through (the suggestion is hidden) to the editor's last binding, which
    // leaves the text (#x6p477n2); back in it, deleting back to a matching query (just "/")
    // opens the menu again.
    await page.keyboard.press('Escape');
    await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('.ProseMirror'))).toBe(false);
    await page.locator('.ProseMirror').focus();
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await expect(body).toContainText('A /');
    await expect(menu).toBeVisible();
  });

  test('Escape dismisses the slash menu for the rest of that suggestion (#vcbjketm)', async ({ page, vault }) => {
    const { body } = await openPage(page, vault, 'Escape slash');
    await page.keyboard.type('/');
    const menu = page.getByTestId('slash-menu');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    // Typing on must not bring it back for the same "/" ("to" matched To-do).
    await page.keyboard.type('to');
    await expect(menu).toHaveCount(0);
    await page.keyboard.press('Enter');
    await page.keyboard.type('next');
    await expect(body).toContainText('/to');
    await expect(body.locator('p').last()).toHaveText('next');
  });

  test('markdown from the API renders and edits round-trip to disk', async ({
    page,
    vault,
    request,
  }) => {
    const markdown = [
      '# Round trip',
      '',
      '- bullet one',
      '',
      '1. numbered one',
      '',
      '- [ ] task one',
      '',
      '> quoted',
      '',
      '```',
      'const x = 1;',
      '```',
      '',
      'Original paragraph.',
    ].join('\n');
    const { seeded, body } = await openPage(page, vault, 'Round trip', markdown);

    await expect(body.locator('h1')).toHaveText('Round trip');
    await expect(body.locator('ul li').first()).toContainText('bullet one');
    await expect(body.locator('ol li')).toContainText('numbered one');
    await expect(body.getByRole('checkbox')).toBeVisible();
    await expect(body.locator('blockquote')).toContainText('quoted');
    await expect(body.locator('pre')).toContainText('const x = 1;');

    await body.getByText('Original paragraph.').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Appended.');
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', {
      timeout: 10_000,
    });

    const saved = await (
      await request.get(`${API_URL}/api/pages/${encodeURIComponent(seeded.id)}`)
    ).json();
    expect(saved.content).toContain('# Round trip');
    expect(saved.content).toContain('bullet one');
    expect(saved.content).toContain('numbered one');
    expect(saved.content).toContain('task one');
    expect(saved.content).toContain('quoted');
    expect(saved.content).toContain('const x = 1;');
    expect(saved.content).toContain('Appended.');

    await page.reload();
    await expect(page.getByTestId('editor-content')).toContainText('Appended.');
  });

  test('mixed bullet and to-do lists parse without an extra empty to-do (#gd2cpx2c)', async ({
    page,
    vault,
    request,
  }) => {
    const markdown = '- a\n- b\n\n- [x] c\n- [ ] d';
    const { seeded, body } = await openPage(page, vault, 'Mixed lists', markdown);

    const bullets = body.locator('ul:not([data-type="taskList"]) > li');
    const tasks = body.locator('ul[data-type="taskList"] > li');
    await expect(bullets).toHaveCount(2);
    await expect(tasks).toHaveCount(2);
    await expect(bullets).toHaveText(['a', 'b']);
    await expect(tasks).toHaveText(['c', 'd']);
    await expect(body.getByRole('checkbox')).toHaveCount(2);
    // No phantom empty to-do row from the old loose-list parse.
    await expect(body.locator('li')).toHaveCount(4);

    // No edit is made, so there is nothing to autosave; the seeded Markdown
    // must still be intact on disk.
    const saved = await (
      await request.get(`${API_URL}/api/pages/${encodeURIComponent(seeded.id)}`)
    ).json();
    expect(saved.content).toContain('- a\n- b');
    expect(saved.content).toContain('- [x] c');
    expect(saved.content).toContain('- [ ] d');

    await page.reload();
    await expect(body.locator('ul:not([data-type="taskList"]) > li')).toHaveCount(2);
    await expect(body.locator('ul[data-type="taskList"] > li')).toHaveCount(2);
    await expect(body.locator('li')).toHaveCount(4);
  });

  test('undo after a # shortcut restores literal text and redo round-trips (#ihi666yy)', async ({
    page,
    vault,
    request,
  }) => {
    const { seeded, body } = await openPage(page, vault, 'Undo redo');

    await page.keyboard.type('# Heading');
    await expect(body.locator('h1')).toHaveText('Heading');

    // LIFO undo: the typed text is undone but the literal "#" marker remains,
    // instead of an empty block (or the whole heading being wiped).
    await page.keyboard.press(`${MOD}+z`);
    await expect(body.locator('h1')).toHaveCount(0);
    await expect(body).toHaveText('#');

    // Redo with Shift+Mod+z restores the heading.
    await page.keyboard.press(`Shift+${MOD}+z`);
    await expect(body.locator('h1')).toHaveText('Heading');
    await expect(body).not.toContainText('# Heading');

    // The same round-trip via Mod+y (Ctrl+Y on Linux/Windows).
    await page.keyboard.press(`${MOD}+z`);
    await expect(body.locator('h1')).toHaveCount(0);
    await expect(body).toHaveText('#');
    await page.keyboard.press(`${MOD}+y`);
    await expect(body.locator('h1')).toHaveText('Heading');
    await expect(body).toHaveText('Heading');

    // No ProseMirror/DOM desync: the saved Markdown and a reload agree.
    await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', {
      timeout: 10_000,
    });
    const saved = await (
      await request.get(`${API_URL}/api/pages/${encodeURIComponent(seeded.id)}`)
    ).json();
    expect(saved.content).toContain('# Heading');

    await page.reload();
    const reloaded = page.getByTestId('editor-content');
    await expect(reloaded.locator('h1')).toHaveText('Heading');
    await expect(reloaded).not.toContainText('# Heading');
  });
});
