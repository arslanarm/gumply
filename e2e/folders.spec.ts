import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * D33 (#mf397jyx): folders with no page of their own (every Obsidian vault)
 * show in the sidebar as folder items instead of vanishing.
 */

const exists = (relative: string) =>
  fs.access(path.join(E2E_VAULT, relative)).then(
    () => true,
    () => false,
  );

async function writeVault(files: Record<string, string>) {
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(E2E_VAULT, relative);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, 'utf8');
  }
}

/** The Obsidian-style vault from the bug report, plus a page linking into a folder by path. */
async function obsidianVault(request: Parameters<typeof api.listPages>[0]) {
  await writeVault({
    'Work/Ideas.md': 'Work ideas',
    'Home/Ideas.md': 'Home ideas',
    'Recipes/Pancakes.md': 'Pancakes',
    'Recipes/Soup.md': 'Soup',
    'Recipes/menu.pdf': '%PDF-1.4',
    'Index.md': 'See [[Work/Ideas]] and [[Home/Ideas|home]].',
  });
  // The vault watcher picks the files up.
  await expect
    .poll(async () => (await api.listPages(request)).filter((meta) => meta.kind === 'folder').map((meta) => meta.id).sort(), {
      timeout: 10_000,
    })
    .toEqual(['Home', 'Recipes', 'Work']);
}

const row = (page: Page, id: string) => page.getByTestId(`page-item-${id}`);

test.describe('plain folders in the sidebar (D33)', () => {
  test('folders show as collapsed folder rows; their pages sit inside, not at the top level', async ({ page, request, vault }) => {
    void vault; // resets the vault before and after
    await obsidianVault(request);
    await page.goto('/#/Index');
    const sidebar = page.getByTestId('sidebar');
    await expect(row(page, 'Work')).toBeVisible();
    await expect(page.getByTestId('folder-icon-Work')).toBeVisible();
    // Folders first, then pages; folders start collapsed, as in Obsidian.
    await expect(sidebar.locator('[role="treeitem"] .page-item-title')).toHaveText(['Home', 'Recipes', 'Work', 'Index']);
    await expect(row(page, 'Work/Ideas')).toHaveCount(0);

    await row(page, 'Work').click();
    await expect(row(page, 'Work/Ideas')).toBeVisible();
    await expect(page.getByTestId('folder-view-title')).toHaveText('Work');
    await expect(page.getByTestId('folder-item-Work/Ideas')).toContainText('Ideas');
    await row(page, 'Home').click();
    await expect(row(page, 'Home/Ideas')).toBeVisible();
    // Two "Ideas" rows, each under its own folder.
    await expect(row(page, 'Work').locator('xpath=..').getByTestId('page-item-Work/Ideas')).toBeVisible();
    await expect(row(page, 'Home').locator('xpath=..').getByTestId('page-item-Home/Ideas')).toBeVisible();

    // Viewing a folder never writes a file.
    expect(await exists('Work.md')).toBe(false);
    expect(await exists('Home.md')).toBe(false);

    // Clicking the open folder again closes it.
    await row(page, 'Home').click();
    await expect(row(page, 'Home/Ideas')).toHaveCount(0);
  });

  test('the folder view opens items and makes new pages inside the folder', async ({ page, request, vault }) => {
    void vault; // resets the vault before and after
    await obsidianVault(request);
    await page.goto('/#/Recipes');
    await expect(page.getByTestId('folder-view-title')).toHaveText('Recipes');
    // Pages and folders are items; the PDF inside is counted as another file.
    await expect(page.getByTestId('folder-view-meta')).toHaveText('Folder · 2 items · 1 other file');
    await page.getByTestId('folder-item-Recipes/Soup').click();
    await expect(page.getByTestId('editor-content')).toContainText('Soup');

    await row(page, 'Recipes').click();
    await page.getByTestId('folder-new-page').click();
    await expect(page.getByTestId('page-title-input')).toBeFocused();
    await page.keyboard.type('Waffles');
    await page.keyboard.press('Enter');
    await expect.poll(() => exists('Recipes/Waffles.md'), { timeout: 10_000 }).toBe(true);
    const meta = (await api.listPages(request)).find((item) => item.id === 'Recipes/Waffles');
    expect(meta?.parentId).toBe('Recipes');
  });

  test('rename a folder: the directory moves and path links follow', async ({ page, request, vault }) => {
    void vault; // resets the vault before and after
    await obsidianVault(request);
    await page.goto('/#/Index');
    await row(page, 'Work').hover();
    await page.getByTestId('page-menu-button-Work').click();
    await page.getByTestId('rename-page-Work').click();
    const input = page.getByTestId('page-rename-input-Work');
    await expect(input).toBeFocused();
    await page.keyboard.type('Office');
    await page.keyboard.press('Enter');
    // Renaming doesn't open the folder: the page stays open.
    await expect(page.getByTestId('editor-content')).toBeVisible();
    await expect(row(page, 'Office')).toBeVisible();
    await expect.poll(() => exists('Office/Ideas.md')).toBe(true);
    expect(await exists('Work')).toBe(false);
    // The open page was rewritten and reloads with the new link.
    await expect
      .poll(async () => (await api.getPage(request, 'Index')).content)
      .toBe('See [[Office/Ideas]] and [[Home/Ideas|home]].');
    await expect(page.getByTestId('editor-content').getByText('Office/Ideas')).toBeVisible();
  });

  test('delete a folder: confirm counts the pages inside, Undo brings it all back', async ({ page, request, vault }) => {
    void vault; // resets the vault before and after
    await obsidianVault(request);
    await page.goto('/#/Index');
    await row(page, 'Recipes').hover();
    await page.getByTestId('page-menu-button-Recipes').click();
    await expect(page.getByTestId('duplicate-page-Recipes')).toHaveCount(0);
    await page.getByTestId('delete-page-Recipes').click();
    const dialog = page.getByTestId('delete-confirm-dialog');
    await expect(dialog).toContainText('Delete “Recipes”?');
    await expect(dialog).toContainText('Its 2 pages and 1 other file will be moved to the trash.');
    await page.getByTestId('delete-confirm').click();
    await expect(row(page, 'Recipes')).toHaveCount(0);
    expect(await exists('Recipes')).toBe(false);

    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(row(page, 'Recipes')).toBeVisible();
    expect(await exists('Recipes/Soup.md')).toBe(true);
  });

  test('a folder deleted in the sidebar is in the Trash and restores as a folder with everything inside (#ppag3ugh)', async ({
    page,
    request,
    vault,
  }) => {
    void vault; // resets the vault before and after
    await obsidianVault(request);
    await page.goto('/#/Index');
    await row(page, 'Recipes').hover();
    await page.getByTestId('page-menu-button-Recipes').click();
    await page.getByTestId('delete-page-Recipes').click();
    await page.getByTestId('delete-confirm').click();
    await expect(row(page, 'Recipes')).toHaveCount(0);

    await page.getByTestId('sidebar-trash').click();
    const entry = page.getByTestId('trash-item-Recipes');
    await expect(entry).toBeVisible();
    await expect(entry.getByTestId('trash-child-Soup')).toBeVisible();
    await expect(entry.getByTestId('trash-child-Pancakes')).toBeVisible();
    await entry.getByTestId('trash-restore').click();
    await expect(entry).toHaveCount(0);

    // Back as a plain folder (no Recipes.md written), with its pages and other files.
    await expect(page.getByTestId('folder-icon-Recipes')).toBeVisible();
    expect(await exists('Recipes.md')).toBe(false);
    expect(await exists('Recipes/menu.pdf')).toBe(true);
    const meta = (await api.listPages(request)).find((item) => item.id === 'Recipes/Soup');
    expect(meta?.parentId).toBe('Recipes');
    expect(await api.listTrash(request)).toEqual([]);
  });

  test('drag a page onto a folder moves it there', async ({ page, request, vault }) => {
    void vault; // resets the vault before and after
    await obsidianVault(request);
    await page.goto('/#/Index');
    await row(page, 'Index').dragTo(row(page, 'Work'));
    await expect.poll(() => exists('Work/Index.md'), { timeout: 10_000 }).toBe(true);
    await expect(row(page, 'Work/Index')).toBeVisible();
  });

  // #q3wp8gb2: deleting the only sub-page leaves `Plan/` on disk with no indexed sub-page.
  // Dragging the page out must take that folder along, not leave a plain "Plan" folder behind.
  test('drag a page whose only sub-page was deleted: its empty folder moves too', async ({ page, request, vault }) => {
    void vault; // resets the vault before and after
    await writeVault({
      'Other.md': 'Other',
      'Plan.md': 'Plan note',
      'Plan/Step.md': 'Step',
    });
    await expect
      .poll(async () => (await api.listPages(request)).map((meta) => meta.id).sort(), { timeout: 10_000 })
      .toEqual(['Other', 'Plan', 'Plan/Step']);
    await api.deletePage(request, 'Plan/Step');
    await expect.poll(() => exists('Plan/Step.md'), { timeout: 10_000 }).toBe(false);
    expect(await exists('Plan')).toBe(true);

    await page.goto('/#/Other');
    await row(page, 'Plan').dragTo(row(page, 'Other'));
    await expect.poll(() => exists('Other/Plan.md'), { timeout: 10_000 }).toBe(true);
    // The note's old, now-empty folder went with it: no plain "Plan" folder is left.
    expect(await exists('Plan')).toBe(false);
    await expect(row(page, 'Plan')).toHaveCount(0);
    await expect(page.getByTestId('folder-icon-Plan')).toHaveCount(0);
    // The page is under its new parent.
    await expect(row(page, 'Other/Plan')).toBeVisible();
    const meta = (await api.listPages(request)).find((item) => item.id === 'Other/Plan');
    expect(meta?.parentId).toBe('Other');
  });

  test('folders are not search results or link suggestions; opening a page reveals its folder', async ({ page, request, vault }) => {
    void vault; // resets the vault before and after
    await obsidianVault(request);
    await page.goto('/#/Index');
    // Wait for the app: the Ctrl/Cmd+K listener is registered on mount.
    await expect(page.getByTestId('editor-content')).toBeVisible();
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('quick-switcher-input')).toBeFocused();
    const search = page.getByTestId('quick-switcher-input');
    await search.fill('Recipes');
    // A plain word finds the folder's pages, but the folder itself is no result.
    await expect(page.getByTestId('search-result-Recipes/Pancakes')).toBeVisible();
    await expect(page.getByTestId('search-result-Recipes/Soup')).toBeVisible();
    await expect(page.getByTestId('search-result-Recipes')).toHaveCount(0);
    await expect(page.getByTestId('quick-switcher')).not.toContainText('No pages match');
    await search.fill('Pancakes');
    await expect(page.getByTestId('quick-switcher').getByRole('option').first()).toContainText('Pancakes');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('editor-content')).toContainText('Pancakes');
    // The closed folder opened to show where the page lives.
    await expect(row(page, 'Recipes/Pancakes')).toHaveClass(/is-selected/);

    await page.getByTestId('editor-content').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' [[Wor');
    await expect(page.getByTestId('link-menu')).toBeVisible();
    // The folder "Work" is no link target: only "Create “Wor”" is offered.
    await expect(page.getByTestId('link-menu')).toContainText('Create “Wor”');
    await expect(page.getByTestId('link-menu').getByRole('option').filter({ hasText: /^\s*Work\s*$/ })).toHaveCount(0);
  });

  test('a vault opens on its root page, even when folders come first in the tree (#z9b6zg47)', async ({ page, request, vault }) => {
    void vault;
    await writeVault({ 'files/a.pdf': '%PDF', 'Work/Plan.md': 'The plan', 'Index.md': 'Start here' });
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Index');
    await page.goto('/');
    await expect(page).toHaveURL(/#\/Index$/);
    await expect(page.getByTestId('editor-content')).toContainText('Start here');
  });

  test('without a root page, a vault opens on the first page inside its folders, not a folder (#z9b6zg47)', async ({ page, request, vault }) => {
    void vault;
    await writeVault({
      'files/a.pdf': '%PDF',
      'files/b.pdf': '%PDF',
      'Work/Plan.md': 'The plan',
    });
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Work/Plan');
    await page.goto('/');
    await expect(page).toHaveURL(/#\/Work\/Plan$/);
    await expect(page.getByTestId('editor-content')).toContainText('The plan');
    // Its folder opened to show where it is; the files folder says it has no pages.
    await expect(row(page, 'Work/Plan')).toHaveClass(/is-selected/);
    await row(page, 'files').click();
    await expect(page.getByTestId('folder-view-meta')).toHaveText('Folder · 2 other files');
    await expect(page.getByTestId('folder-view-empty')).toHaveText('No pages here yet.');
  });

  test('a vault of files only says "No pages yet"', async ({ page, request, vault }) => {
    void vault;
    await writeVault({ 'photos/beach.jpg': 'jpg' });
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('photos');
    await page.goto('/');
    await expect(page.getByTestId('empty-state')).toContainText('No pages yet.');
    await expect(page.getByTestId('folder-view')).toHaveCount(0);
  });
});
