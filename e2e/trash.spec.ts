import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect, api } from './fixtures';
import { E2E_VAULT } from './support/env';
import { deletePageFromHeader, expectPageTitle } from './support/ui';

/**
 * v0.6 C (#ppag3ugh): the Trash view. Delete → Trash → Restore, a read-only
 * trashed page, restore collisions, Delete forever and Empty trash.
 */
test.describe('trash', () => {
  test('delete → trash → restore, with sub-pages and a read-only trashed page', async ({ page, vault }) => {
    const [projects] = await vault.seed([{ title: 'Projects' }]);
    const [plan] = await vault.seed([{ title: 'Plan', parentId: projects.id, content: 'The plan body with **bold** text.' }]);
    await vault.seed([{ title: 'Week 1', parentId: plan.id }]);

    await page.goto(`/#/${plan.id}`);
    await expectPageTitle(page, 'Plan');
    // An empty trash shows no count.
    await expect(page.getByTestId('sidebar-trash')).toBeVisible();
    await expect(page.getByTestId('sidebar-trash-count')).toHaveCount(0);

    await deletePageFromHeader(page);
    await page.getByTestId('delete-confirm').click();
    await expect(page.getByTestId(`page-item-${plan.id}`)).toHaveCount(0);
    await expect(page.getByTestId('sidebar-trash-count')).toHaveText('2');

    // The trash lists it under where it was, with its sub-page below it.
    await page.getByTestId('sidebar-trash').click();
    await expect(page).toHaveURL(/#trash$/);
    const entry = page.getByTestId('trash-item-Plan');
    await expect(entry).toContainText('in Projects');
    await expect(entry).toContainText('deleted just now');
    await expect(page.getByTestId('trash-child-Week 1')).toBeVisible();

    // Search by title (a sub-page's title finds its entry).
    await page.getByTestId('trash-search').fill('week');
    await expect(entry).toBeVisible();
    await page.getByTestId('trash-search').fill('nothing like this');
    await expect(page.getByTestId('trash-no-match')).toBeVisible();
    await page.getByTestId('trash-search').fill('');

    // Opening it shows the page read-only, with a Restore banner.
    await entry.getByRole('button', { name: /Plan/ }).first().click();
    await expect(page.getByTestId('trashed-banner')).toContainText('This page is in the trash.');
    await expect(page.getByTestId('trashed-title')).toHaveText('Plan');
    const body = page.getByTestId('trashed-page').locator('.ProseMirror');
    await expect(body).toContainText('The plan body with bold text.');
    await expect(body).toHaveAttribute('contenteditable', 'false');
    await body.click();
    await page.keyboard.type('typed into the trash');
    await expect(body).not.toContainText('typed into the trash');
    // No formatting on a trashed page: no selection toolbar, and a right-click
    // gets the browser's own menu, not the editor's (#bg3cb83t).
    await body.getByText('bold').dblclick();
    await expect(page.getByTestId('selection-toolbar')).toHaveCount(0);
    await body.getByText('bold').click({ button: 'right' });
    await expect(page.getByTestId('editor-context-menu')).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Restore: back where it was, with the sub-page, and opened.
    await page.getByTestId('trashed-restore').click();
    await expectPageTitle(page, 'Plan');
    await expect(page.getByTestId('undo-toast')).toContainText('Restored “Plan”.');

    await expect(page.getByTestId(`page-item-${plan.id}`)).toBeVisible();
    expect((await vault.pages()).map((meta) => meta.id).sort()).toEqual([
      'Projects',
      'Projects/Plan',
      'Projects/Plan/Week 1',
    ]);
    await expect(page.getByTestId('sidebar-trash-count')).toHaveCount(0);
    const restored = await api.getPage(page.request, plan.id);
    expect(restored.content).toBe('The plan body with **bold** text.');
  });

  test('restore goes to the top level when its folder page is gone, and adds 2 to a taken name', async ({
    page,
    vault,
    request,
  }) => {
    const [a] = await vault.seed([{ title: 'Area' }]);
    const [notes] = await vault.seed([{ title: 'Notes', parentId: a.id }]);
    await api.deletePage(request, notes.id);
    await api.deletePage(request, a.id);
    await vault.seed([{ title: 'Notes' }]);

    await page.goto('/#trash');
    const entry = page.getByTestId('trash-item-Notes');
    await expect(entry).toContainText('in Area (no longer there)');
    await entry.hover();
    await entry.getByTestId('trash-restore').click();

    const toast = page.getByTestId('undo-toast');
    await expect(toast).toContainText(
      'Restored “Notes” to the top level as “Notes 2”: “Area” is no longer there and that name was taken.',
    );
    // Two rows you can tell apart (D20): the restored page is titled by its new name.
    await expect(page.getByTestId('page-item-Notes 2')).toContainText('Notes 2');
    await expect(page.getByTestId('page-item-Notes')).toContainText('Notes');
    // The toast stays readable (it isn't cut short by an earlier toast's timer).
    await page.waitForTimeout(5_000);
    await expect(toast).toBeVisible();
    await expect(entry).toHaveCount(0);
    await expect(page.getByTestId('trash-item-Area')).toBeVisible();
  });

  test('a restore into a taken name says so and offers Open', async ({ page, vault, request }) => {
    const [old] = await vault.seed([{ title: 'Café ideas' }]);
    await api.deletePage(request, old.id);
    await vault.seed([{ title: 'Café ideas' }]);

    await page.goto('/#trash');
    const entry = page.getByTestId('trash-item-Café ideas');
    await entry.hover();
    await entry.getByTestId('trash-restore').click();

    const toast = page.getByTestId('undo-toast');
    await expect(toast).toContainText('Restored “Café ideas” as “Café ideas 2”: that name was taken.');
    const open = toast.getByRole('button', { name: 'Open' });
    await expect(open).toBeVisible();
    await open.click();
    await expectPageTitle(page, 'Café ideas 2');
  });

  test('a restore to the top level because the folder is gone says so and offers Open', async ({
    page,
    vault,
    request,
  }) => {
    const [projects] = await vault.seed([{ title: 'Projects' }]);
    const [notes] = await vault.seed([{ title: 'Notes', parentId: projects.id }]);
    await api.deletePage(request, notes.id);
    await api.deletePage(request, projects.id);

    await page.goto('/#trash');
    const entry = page.getByTestId('trash-item-Notes');
    await entry.hover();
    await entry.getByTestId('trash-restore').click();

    const toast = page.getByTestId('undo-toast');
    await expect(toast).toContainText('Restored “Notes” to the top level: “Projects” is no longer there.');
    const open = toast.getByRole('button', { name: 'Open' });
    await expect(open).toBeVisible();
    await open.click();
    await expectPageTitle(page, 'Notes');
  });

  test('a plain restore keeps the same toast, without an Open action', async ({ page, vault, request }) => {
    const [plain] = await vault.seed([{ title: 'Plain' }]);
    await api.deletePage(request, plain.id);

    await page.goto('/#trash');
    const entry = page.getByTestId('trash-item-Plain');
    await entry.hover();
    await entry.getByTestId('trash-restore').click();

    const toast = page.getByTestId('undo-toast');
    await expect(toast).toContainText('Restored “Plain”.');
    await expect(toast.getByRole('button', { name: 'Open' })).toHaveCount(0);
  });

  test('Delete forever and Empty trash ask first, then delete for good', async ({ page, vault, request }) => {
    const created = await vault.seed([{ title: 'Xray' }, { title: 'Yankee' }, { title: 'Zulu' }]);
    for (const item of created) await api.deletePage(request, item.id);

    await page.goto('/#trash');
    const xray = page.getByTestId('trash-item-Xray');
    await xray.hover();
    await xray.getByTestId('trash-delete-forever').click();
    const dialog = page.getByTestId('trash-confirm-dialog');
    await expect(dialog).toContainText('Delete “Xray” forever?');
    await expect(dialog).toContainText("You can't undo this.");
    await expect(page.getByTestId('trash-confirm-dialog-cancel')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(xray).toBeVisible();

    await xray.hover();
    await xray.getByTestId('trash-delete-forever').click();
    await page.getByTestId('trash-confirm-dialog-confirm').click();
    await expect(xray).toHaveCount(0);
    await expect(page.getByTestId('undo-toast')).toContainText('Deleted “Xray” forever');
    await expect(page.getByTestId('sidebar-trash-count')).toHaveText('2');
    expect((await api.listTrash(request)).map((item) => item.title).sort()).toEqual(['Yankee', 'Zulu']);

    await page.getByTestId('trash-empty').click();
    await expect(dialog).toContainText('Empty the trash?');
    await expect(dialog).toContainText('This deletes 2 pages and whiteboards from your vault for good.');
    await page.getByTestId('trash-confirm-dialog-confirm').click();
    await expect(page.getByTestId('trash-empty-state')).toBeVisible();
    await expect(page.getByTestId('trash-empty')).toBeDisabled();
    await expect(page.getByTestId('sidebar-trash-count')).toHaveCount(0);
    expect(await api.listTrash(request)).toEqual([]);
    // Nothing came back as a page.
    expect(await vault.pages()).toEqual([]);
  });
});

test('a deleted plain folder (D33) is listed, opens as an overview and restores with its files', async ({ page, vault, request }) => {
  await vault.seed([{ title: 'Anchor' }]);
  // What deleting the plain folder "Work" writes to the trash (#mf397jyx).
  const entry = path.join(E2E_VAULT, '.trash', 'e2efolder');
  mkdirSync(path.join(entry, 'Work'), { recursive: true });
  writeFileSync(path.join(entry, 'Work', 'Plan.md'), 'The plan body\n');
  writeFileSync(path.join(entry, 'Work', 'report.pdf'), '%PDF');
  writeFileSync(
    path.join(entry, 'meta.json'),
    JSON.stringify({ id: 'Work', kind: 'folder', file: 'Work', deleted: ['Work', 'Work/Plan'], deletedAt: new Date().toISOString() }),
  );

  await page.goto('/#trash');
  const row = page.getByTestId('trash-item-Work');
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: /Work/ }).first().click();
  await expect(page.getByTestId('trashed-banner')).toContainText('This folder is in the trash.');
  await expect(page.getByTestId('trashed-folder-files')).toContainText('1 other file');
  await page.getByTestId('trashed-page').getByRole('button', { name: 'Plan' }).click();
  await expect(page.getByTestId('trashed-page').locator('.ProseMirror')).toContainText('The plan body');

  await page.getByTestId('trashed-restore').click();
  await expectPageTitle(page, 'Plan');
  expect(readFileSync(path.join(E2E_VAULT, 'Work', 'report.pdf'), 'utf8')).toBe('%PDF');
  expect(await api.listTrash(request)).toEqual([]);
});

test('a toast that replaces another gets its own 8 s (restore right after a delete)', async ({ page, vault }) => {
  const [seeded] = await vault.seed([{ title: 'Quick' }, { title: 'Other' }]);
  await page.goto(`/#/${seeded.id}`);
  await expectPageTitle(page, 'Quick');
  await deletePageFromHeader(page);
  await expect(page.getByTestId('undo-toast')).toContainText('Page deleted');
  await page.getByTestId('sidebar-trash').click();
  const entry = page.getByTestId('trash-item-Quick');
  await entry.locator('.trash-row').hover();
  await entry.getByTestId('trash-restore').click();
  const toast = page.getByTestId('undo-toast');
  await expect(toast).toContainText('Restored “Quick”.');
  // Past the delete toast's own 8 s, which a reused timer used to end this one at.
  await page.waitForTimeout(7_000);
  await expect(toast).toContainText('Restored “Quick”.');
});

test('#g2zntfs8: typing then deleting at once keeps every word in the Trash, in Undo and in the file', async ({ page, vault }) => {
  const [note] = await vault.seed([{ title: 'E1Delete', content: 'Saved body.\n' }]);
  await page.goto(`/#/${note.id}`);
  await expectPageTitle(page, 'E1Delete');
  const body = page.getByTestId('editor-content');
  await body.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Unsaved-before-delete.');
  // Click Delete at once, before the 600 ms autosave: the editor's pending save
  // must be flushed first, so the Trash copy holds the new words.
  await page.evaluate(() => (document.querySelector('[data-testid="delete-page-button-page"]') as HTMLElement).click());
  const toast = page.getByTestId('undo-toast');
  await expect(toast).toContainText('Page deleted');
  await toast.getByRole('button', { name: 'Undo' }).click();
  await expectPageTitle(page, 'E1Delete');
  await expect(page.getByTestId('editor-content')).toContainText('Unsaved-before-delete.');
  expect(readFileSync(path.join(E2E_VAULT, `${note.id}.md`), 'utf8')).toContain('Saved body. Unsaved-before-delete.');

  // Again, then restore from the Trash view: its copy holds the words too.
  await page.getByTestId('editor-content').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' More-unsaved-words.');
  await page.evaluate(() => (document.querySelector('[data-testid="delete-page-button-page"]') as HTMLElement).click());
  await expect(toast).toContainText('Page deleted');
  await page.getByTestId('sidebar-trash').click();
  const entry = page.getByTestId('trash-item-E1Delete');
  await entry.getByRole('button', { name: /E1Delete/ }).first().click();
  await expect(page.getByTestId('trashed-page').locator('.ProseMirror')).toContainText('More-unsaved-words.');
  await page.getByTestId('trashed-restore').click();
  await expectPageTitle(page, 'E1Delete');
  expect(readFileSync(path.join(E2E_VAULT, `${note.id}.md`), 'utf8')).toContain('More-unsaved-words.');
});

test('#g2zntfs8 review: a failed save blocks the delete instead of trashing older text', async ({ page, vault, request }) => {
  const [note] = await vault.seed([{ title: 'E1Blocked', content: 'Saved body.\n' }]);
  await page.goto(`/#/${note.id}`);
  await expectPageTitle(page, 'E1Blocked');
  let fail = true;
  await page.route('**/api/pages/E1Blocked', async (route) => {
    if (fail && route.request().method() === 'PUT') {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
      return;
    }
    await route.continue();
  });
  const body = page.getByTestId('editor-content');
  await body.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Unsaved-kept.');
  await page.evaluate(() => (document.querySelector('[data-testid="delete-page-button-page"]') as HTMLElement).click());
  // The flush failed: the page stays, with its words, and says why.
  await expect(page.getByRole('alert')).toContainText("Couldn't save the page, so it wasn't deleted.");
  await expectPageTitle(page, 'E1Blocked');
  await expect(body).toContainText('Unsaved-kept.');
  expect((await api.listPages(request)).some((item) => item.id === 'E1Blocked')).toBe(true);
  expect(await api.listTrash(request)).toEqual([]);

  // Once saving works, delete goes through and the Trash copy holds every word.
  fail = false;
  await deletePageFromHeader(page);
  await expect(page.getByTestId('undo-toast')).toContainText('Page deleted');
  await page.getByTestId('sidebar-trash').click();
  const entry = page.getByTestId('trash-item-E1Blocked');
  await entry.getByRole('button', { name: /E1Blocked/ }).first().click();
  await expect(page.getByTestId('trashed-page').locator('.ProseMirror')).toContainText('Unsaved-kept.');
});

// #2cj8pk4g: a "my note vanished" report can be answered from the vault's local delete log.
test('#2cj8pk4g: a sidebar delete is recorded in .gumply/delete-log.jsonl', async ({ page, vault }) => {
  const [note] = await vault.seed([{ title: 'Sidebar delete log' }]);
  await page.goto(`/#/${note.id}`);
  const row = page.getByTestId(`page-item-${note.id}`);
  await row.hover();
  await page.getByTestId(`page-menu-button-${note.id}`).click();
  await page.getByTestId(`delete-page-${note.id}`).click();
  await expect(row).toHaveCount(0);

  const log = path.join(E2E_VAULT, '.gumply', 'delete-log.jsonl');
  await expect
    .poll(
      () => {
        try {
          return readFileSync(log, 'utf8');
        } catch {
          return '';
        }
      },
      { timeout: 10_000 },
    )
    .toContain(`"id":"${note.id}"`);

  const line = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((value) => JSON.parse(value) as { id: string; file: string; trashId: string; source: string })
    .filter((entry) => entry.id === note.id)
    .at(-1);
  expect(line?.source).toBe('sidebar');
  expect(line?.file).toBe(`${note.id}.md`);
  expect(line?.trashId).toBeTruthy();
});

test('#zm263czx: the header keeps Delete in its "…" menu, not beside Rename; Delete there still trashes and Undo restores', async ({ page, vault }) => {
  const [note] = await vault.seed([{ title: 'MenuDelete', content: 'Body.\n' }]);
  await page.goto(`/#/${note.id}`);
  await expectPageTitle(page, 'MenuDelete');

  // No one-click Delete next to the rename pencil any more.
  await expect(page.getByTestId('rename-page-button')).toBeVisible();
  await expect(page.getByTestId('page-more-button')).toBeVisible();
  await expect(page.getByTestId('delete-page-button-page')).toBeHidden();

  // The "…" menu labels it and still trashes the page, with the Undo toast.
  await page.getByTestId('page-more-button').click();
  const menu = page.getByTestId('page-more-menu');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Delete page' })).toBeVisible();
  await page.getByTestId('delete-page-button-page').click();
  await expect(page.getByTestId('undo-toast')).toContainText('Page deleted');
  await expect(page.getByTestId(`page-item-${note.id}`)).toHaveCount(0);

  await page.getByTestId('undo-toast').getByRole('button', { name: 'Undo' }).click();
  await expectPageTitle(page, 'MenuDelete');
  await expect(page.getByTestId(`page-item-${note.id}`)).toBeVisible();
});

test('#zm263czx: the header "…" menu opens with focus inside it, never on Delete (#x6p477n2), and closes on Tab or scrolling', async ({ page, vault }) => {
  const body = Array.from({ length: 80 }, (_, index) => `Line ${index + 1}.`).join('\n\n');
  const [note] = await vault.seed([{ title: 'MenuKeys', content: `${body}\n` }]);
  await page.goto(`/#/${note.id}`);
  await expectPageTitle(page, 'MenuKeys');
  const more = page.getByTestId('page-more-button');
  const menu = page.getByTestId('page-more-menu');
  const remove = page.getByTestId('delete-page-button-page');

  // Enter on "…" opens it with focus in the menu, once it is placed, but not on Delete: a key
  // pressed right after must not trash the page (#x6p477n2). Delete is last; End reaches it.
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[data-testid="page-more-menu"]'))).toBe(true);
  await expect(remove).not.toBeFocused();
  await expect(menu.getByRole('menuitem').last()).toHaveAttribute('data-testid', 'delete-page-button-page');
  await page.keyboard.press('End');
  await expect(remove).toBeFocused();

  // Tab closes it instead of leaving a fixed menu behind.
  await page.keyboard.press('Tab');
  await expect(menu).toBeHidden();

  // A fixed menu must not float over the text when the page scrolls.
  await more.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[data-testid="page-more-menu"]'))).toBe(true);
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('main.content')!.scrollTop = 400;
  });
  await expect(menu).toBeHidden();
  await expectPageTitle(page, 'MenuKeys');
});
