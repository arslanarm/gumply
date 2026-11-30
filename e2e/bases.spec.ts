import fs from 'node:fs/promises';
import path from 'node:path';
import type { APIRequestContext, Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';
import { expectPageTitle } from './support/ui';
import { pickDate } from './support/date-picker';

/**
 * v0.7 B (#sg36ng2d, D34, spec/api-bases): database views are Obsidian Bases
 * `.base` files. The table runs on the server; every change writes Obsidian
 * syntax and only the lines it changed.
 */

const read = (relative: string) => fs.readFile(path.join(E2E_VAULT, relative), 'utf8');
const exists = (relative: string) =>
  fs.access(path.join(E2E_VAULT, relative)).then(
    () => true,
    () => false,
  );

async function writeVault(request: APIRequestContext, files: Record<string, string>) {
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(E2E_VAULT, relative);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, 'utf8');
  }
  const ids = Object.keys(files).map((file) => file.replace(/\.md$/, ''));
  // The vault watcher picks the files up.
  await expect
    .poll(async () => {
      const listed = new Set((await api.listPages(request)).map((meta) => meta.id));
      return ids.every((id) => listed.has(id));
    }, { timeout: 10_000 })
    .toBe(true);
}

/** A base the way Obsidian writes one, with a comment and a view Gumply doesn't draw. */
const TASKS_BASE = `# Project tasks
filters:
  and:
    - file.inFolder("Projects")
views:
  - type: table
    name: All tasks
    order:
      - file.name
      - status
      - due
      - estimate
    sort:
      - property: due
        direction: ASC
  - type: map
    name: Places
    mapZoom: { level: 3 }
`;

const PROJECT_FILES = {
  'Projects/Alpha.md': '---\nstatus: Todo\ndue: 2026-12-01\nestimate: 3\n---\nAlpha\n',
  'Projects/Beta.md': '---\nstatus: Doing\ndue: 2026-11-25\nestimate: 5\n---\nBeta\n',
  'Projects/Gamma.md': '---\nstatus: Done\nestimate: 1\n---\nGamma\n',
  'Elsewhere.md': '---\nstatus: Todo\n---\nNot a project\n',
  'Projects/Tasks.base': TASKS_BASE,
};

const titles = (page: Page) => page.getByTestId('base-table').locator('.base-title-text');

test.describe('database views (.base, D34)', () => {
  test('a .base file is a tree item that opens as a table of its folder, and opening it writes nothing', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, PROJECT_FILES);
    await page.goto('/#/Projects/Tasks.base');
    await expectPageTitle(page, 'Tasks');
    await expect(page.getByTestId('base-icon-Projects/Tasks.base')).toBeVisible();

    // The folder's pages, sorted by due date (no date last); Elsewhere is filtered out.
    await expect(titles(page)).toHaveText(['Beta', 'Alpha', 'Gamma']);
    await expect(page.getByTestId('base-table').locator('.base-th-label')).toHaveText(['Name', 'status', 'due', 'estimate']);
    await expect(page.getByTestId('base-cell-Projects/Beta-note.status')).toHaveText('Doing');
    await expect(page.getByTestId('base-count')).toHaveText('3 pages');
    await expect(page.getByTestId('base-source-button')).toContainText('In Projects');

    // A view Gumply doesn't draw is listed and kept.
    await page.getByTestId('base-tab-Places').click();
    await expect(page.getByTestId('base-unsupported')).toContainText('“map” views');

    // Clicking a title opens the page.
    await page.getByTestId('base-tab-All tasks').click();
    await page.getByTestId('base-open-Projects/Alpha').click();
    await expectPageTitle(page, 'Alpha');

    expect(await read('Projects/Tasks.base')).toBe(TASKS_BASE);
  });

  test('filter, sort and properties write Obsidian expressions and only the lines they change', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, PROJECT_FILES);
    await page.goto('/#/Projects/Tasks.base');
    await expect(titles(page)).toHaveText(['Beta', 'Alpha', 'Gamma']);

    // Filter: status is Doing.
    await page.getByTestId('base-filter-button').click();
    await page.getByTestId('base-add-rule').click();
    const rule = page.getByTestId('base-rule');
    await rule.getByTestId('base-rule-property').selectOption('note.status');
    await rule.getByTestId('base-rule-op').selectOption('is');
    await rule.getByTestId('base-rule-value').fill('Doing');
    await rule.getByTestId('base-rule-value').press('Enter');
    await expect(titles(page)).toHaveText(['Beta']);
    await expect
      .poll(() => read('Projects/Tasks.base'))
      .toBe(TASKS_BASE.replace('        direction: ASC\n', '        direction: ASC\n    filters:\n      and:\n        - status == "Doing"\n'));

    // Removing it puts the file back byte for byte.
    await rule.getByRole('button', { name: 'Remove filter' }).click();
    await expect(titles(page)).toHaveText(['Beta', 'Alpha', 'Gamma']);
    await expect.poll(() => read('Projects/Tasks.base')).toBe(TASKS_BASE);
    await page.keyboard.press('Escape');

    // Sort from a column header.
    await page.getByTestId('base-th-note.estimate').click();
    await page.getByTestId('base-column-menu').getByRole('menuitem', { name: 'Sort descending' }).click();
    await expect(titles(page)).toHaveText(['Beta', 'Alpha', 'Gamma']);
    await expect
      .poll(() => read('Projects/Tasks.base'))
      .toBe(
        TASKS_BASE.replace(
          '    sort:\n      - property: due\n        direction: ASC\n',
          '    sort:\n      - property: estimate\n        direction: DESC\n      - property: due\n        direction: ASC\n',
        ),
      );

    // Hide a column from the Properties panel.
    await page.getByTestId('base-properties-button').click();
    await page.getByTestId('base-property-note.due').uncheck();
    await expect(page.getByTestId('base-table').locator('.base-th-label')).toHaveText(['Name', 'status', 'estimate']);
    await expect.poll(() => read('Projects/Tasks.base')).toContain('      - status\n      - estimate\n');
    // The view Gumply doesn't draw is untouched.
    expect(await read('Projects/Tasks.base')).toContain('  - type: map\n    name: Places\n    mapZoom: { level: 3 }\n');
  });

  test('a List filter says "has" for .contains, while a Select keeps "contains" (#4sswah4j)', async ({ page, request, vault }) => {
    void vault;
    const base = `filters:
  and:
    - file.inFolder("Filters")
properties:
  note.status:
    gumplyType: select
    gumplyOptions:
      - value: Done
        color: green
      - value: Doing
        color: blue
      - value: Draft
        color: gray
views:
  - type: table
    name: Table
    order:
      - file.name
      - status
      - labels
`;
    await fs.mkdir(path.join(E2E_VAULT, '.gumply'), { recursive: true });
    await fs.writeFile(path.join(E2E_VAULT, '.gumply', 'types.json'), '{\n  "types": {\n    "labels": "multitext"\n  }\n}\n');
    await writeVault(request, {
      'Filters/Filter.base': base,
      'Filters/Alpha.md': '---\nstatus: Done\nlabels:\n  - Later\n---\nAlpha\n',
      'Filters/Beta.md': '---\nstatus: Doing\nlabels:\n  - Todo\n---\nBeta\n',
      'Filters/Gamma.md': '---\nstatus: Draft\n---\nGamma\n',
    });
    await page.goto('/#/Filters/Filter.base');
    await expect(titles(page)).toHaveText(['Alpha', 'Beta', 'Gamma']);

    await page.getByTestId('base-filter-button').click();
    await page.getByTestId('base-add-rule').click();
    const rule = page.getByTestId('base-rule');
    const op = rule.getByTestId('base-rule-op');
    await rule.getByTestId('base-rule-property').selectOption('note.labels');
    // The file keeps Obsidian's `.contains(...)`, but the UI names membership.
    await expect(op).toHaveValue('contains');
    await expect(op.locator('option[value="contains"]')).toHaveText('has');
    await rule.getByTestId('base-rule-value').fill('Later');
    await rule.getByTestId('base-rule-value').press('Enter');
    await expect(titles(page)).toHaveText(['Alpha']);
    await expect.poll(() => read('Filters/Filter.base')).toContain('- labels.contains("Later")');

    // A Select's contains is the same substring Obsidian evaluates.
    await rule.getByTestId('base-rule-property').selectOption('note.status');
    await expect(op.locator('option[value="contains"]')).toHaveText('contains');
  });

  test('the source picks a folder or a tag', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, {
      ...PROJECT_FILES,
      'Elsewhere.md': '---\nstatus: Todo\ntags: [work]\n---\nTagged\n',
    });
    await page.goto('/#/Projects/Tasks.base');
    await expect(titles(page)).toHaveText(['Beta', 'Alpha', 'Gamma']);
    await page.getByTestId('base-source-button').click();
    await page.getByTestId('base-source-tag').fill('work');
    await page.getByTestId('base-source-tag').press('Enter');
    await expect(titles(page)).toHaveText(['Elsewhere']);
    await expect.poll(() => read('Projects/Tasks.base')).toContain('    - file.hasTag("work")\n');
    await expect(page.getByTestId('base-source-button')).toContainText('Tagged #work');
  });

  test('views: add, rename, duplicate and delete tabs', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, PROJECT_FILES);
    await page.goto('/#/Projects/Tasks.base');
    await expect(titles(page)).toHaveCount(3);

    await page.getByTestId('base-add-view').click();
    await page.getByTestId('base-add-view-table').click();
    await expect(page.getByTestId('base-tab-Table')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => read('Projects/Tasks.base')).toContain('  - type: table\n    name: Table\n    order:\n      - file.name\n');

    await page.getByTestId('base-tab-Table').dblclick();
    await page.getByTestId('base-tab-rename').fill('Quick look');
    await page.getByTestId('base-tab-rename').press('Enter');
    await expect(page.getByTestId('base-tab-Quick look')).toBeVisible();
    await expect.poll(() => read('Projects/Tasks.base')).toContain('    name: Quick look\n');

    await page.getByTestId('base-tab-Quick look').click();
    await page.getByTestId('base-duplicate-view').click();
    await expect(page.getByTestId('base-tab-Quick look copy')).toHaveAttribute('aria-selected', 'true');

    await page.getByTestId('base-tab-Quick look copy').click();
    await page.getByTestId('base-delete-view').click();
    // A click selects a tab; a click on the selected tab opens its menu.
    await page.getByTestId('base-tab-Quick look').click();
    await expect(page.getByTestId('base-tab-Quick look')).toHaveAttribute('aria-selected', 'true');
    await page.getByTestId('base-tab-Quick look').click();
    await page.getByTestId('base-delete-view').click();
    await expect(page.getByTestId('base-tab-Quick look')).toHaveCount(0);
    await expect.poll(() => read('Projects/Tasks.base')).toBe(TASKS_BASE);
  });

  test('a new Calendar defaults to file.ctime, not another database\'s date property (report/hunt-1-0-b finding 1)', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, {
      'Films.base':
        'gumply:\n  rows: Films\nfilters:\n  and:\n    - file.folder == "Films"\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n      - year\n',
      'Films/Dune.md': '---\nyear: 2021\n---\nDune\n',
      'Reading/List.base':
        'filters:\n  and:\n    - file.inFolder("Reading")\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n      - finished\n',
      'Reading/Book.md': '---\nfinished: 2026-05-01\n---\nBook\n',
    });
    await page.goto('/#/Films.base');
    await expect(titles(page)).toHaveText(['Dune']);

    // The vault's other database has a date; this one has none, so the new Calendar uses file.ctime.
    await page.getByTestId('base-add-view').click();
    await page.getByTestId('base-add-view-calendar').click();
    await expect(page.getByTestId('base-tab-Calendar')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => read('Films.base')).toContain('  - type: calendar\n    name: Calendar\n    order:\n      - file.name\n    dateProperty: file.ctime\n');
    expect(await read('Films.base')).not.toContain('note.finished');
  });

  test('Undo of Delete view keeps a config edit made just before it (coalesced History, review of #hqm4nuu9)', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, PROJECT_FILES);
    await page.goto('/#/Projects/Tasks.base');
    await expect(titles(page)).toHaveCount(3);
    // A recent app version: rename a view, then delete another within the 5-min coalescing window.
    await page.getByTestId('base-tab-All tasks').dblclick();
    await page.getByTestId('base-tab-rename').fill('Everything');
    await page.getByTestId('base-tab-rename').press('Enter');
    await expect(page.getByTestId('base-tab-Everything')).toBeVisible();
    await expect.poll(() => read('Projects/Tasks.base')).toContain('name: Everything');

    await page.getByTestId('base-tab-Places').click();
    await page.getByTestId('base-tab-Places').click();
    await page.getByTestId('base-delete-view').click();
    await expect(page.getByTestId('base-tab-Places')).toHaveCount(0);

    // Undo brings the view back and keeps the rename, not the stale pre-rename bytes.
    await page.getByTestId('undo-delete').click();
    await expect(page.getByTestId('base-tab-Places')).toBeVisible();
    await expect(page.getByTestId('base-tab-Everything')).toBeVisible();
    await expect.poll(() => read('Projects/Tasks.base')).toContain('name: Places');
    expect(await read('Projects/Tasks.base')).toContain('name: Everything');
    expect(await read('Projects/Tasks.base')).not.toContain('name: All tasks');
  });

  test('Delete view offers an Undo toast that restores the .base byte for byte (report/hunt-1-0-b finding 4)', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, PROJECT_FILES);
    await page.goto('/#/Projects/Tasks.base');
    await expect(titles(page)).toHaveCount(3);
    await page.getByTestId('base-tab-Places').click();
    await expect(page.getByTestId('base-tab-Places')).toHaveAttribute('aria-selected', 'true');

    // Delete the active view: its tab goes at once, with an Undo toast.
    await page.getByTestId('base-tab-Places').click();
    await page.getByTestId('base-delete-view').click();
    await expect(page.getByTestId('base-tab-Places')).toHaveCount(0);
    await expect(page.getByTestId('undo-toast')).toContainText('View “Places” deleted');
    await expect.poll(() => read('Projects/Tasks.base')).not.toContain('name: Places');

    // Undo puts the view back exactly as the file had it.
    await page.getByTestId('undo-delete').click();
    await expect(page.getByTestId('base-tab-Places')).toBeVisible();
    await expect(page.getByTestId('undo-toast')).toHaveCount(0);
    await expect.poll(() => read('Projects/Tasks.base')).toBe(TASKS_BASE);
  });

  test('a view of pages inside a folder; + New adds a page to the source folder; the sidebar\'s New database owns its rows folder', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, PROJECT_FILES);
    await page.goto('/#/Projects/Alpha');
    await expectPageTitle(page, 'Alpha');

    // ⋯ on the folder → Add view of pages inside: a table of that folder.
    await page.getByTestId('page-item-Projects').hover();
    await page.getByTestId('page-menu-button-Projects').click();
    await page.getByTestId('add-base-Projects').click();
    await expect(page.getByTestId('base-page')).toBeVisible();
    const input = page.getByTestId('page-title-input');
    await expect(input).toBeFocused();
    await input.fill('Sprint');
    await input.press('Enter');
    await expect(page.getByTestId('page-item-Projects/Sprint.base')).toBeVisible();
    await expect.poll(() => read('Projects/Sprint.base')).toBe(
      'filters:\n  and:\n    - file.inFolder("Projects")\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n',
    );
    await expect(titles(page)).toHaveText(['Alpha', 'Beta', 'Gamma']);

    // + New: a page in Projects, its title open for typing.
    await page.getByTestId('base-new-row').click();
    const title = page.locator('[data-testid^="base-title-input-"]');
    await expect(title).toBeFocused();
    await title.fill('Delta');
    await title.press('Enter');
    await expect(titles(page)).toHaveText(['Alpha', 'Beta', 'Delta', 'Gamma']);
    await expect.poll(() => exists('Projects/Delta.md')).toBe(true);

    // #7prbquxu: the sidebar's New database: an empty table with its own rows folder next to it.
    await page.getByTestId('new-base-button').click();
    await expect(page.getByTestId('page-title-input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('page-item-Untitled database.base')).toBeVisible();
    expect(await read('Untitled database.base')).toBe(
      'gumply:\n  rows: Untitled database\nfilters:\n  and:\n    - file.folder == "Untitled database"\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n',
    );
    expect(await exists('Untitled database')).toBe(true);
    await expect(titles(page)).toHaveCount(0);
  });

  test('a base of one folder\'s own pages (file.folder ==, as the Notion import writes) shows that folder, and + New adds its row there', async ({ page, request, vault }) => {
    void vault;
    // As the Notion import lays it out: Reading.base next to its rows folder Reading/.
    const base = 'filters:\n  and:\n    - file.folder == "Library/Reading"\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n';
    await writeVault(request, {
      'Library/Reading.base': base,
      'Library/Reading/Dune.md': 'A book.\n',
      'Library/Reading/Emma.md': 'A book.\n',
      'Library/Shelf.md': 'Next to the rows folder, not a row.\n',
    });
    await page.goto('/#/Library/Reading.base');
    await expect(titles(page)).toHaveText(['Dune', 'Emma']);
    // It used to say "All pages": the source button only knew file.inFolder(…).
    await expect(page.getByTestId('base-source-button')).toContainText('In Library/Reading');

    // + New: the row goes into the rows folder, so it shows in the table (it used to land next to
    // the .base, in Library/, outside the filter, and vanish).
    await page.getByTestId('base-new-row').click();
    const title = page.locator('[data-testid^="base-title-input-"]');
    await expect(title).toBeFocused();
    await title.fill('Faust');
    await title.press('Enter');
    await expect(titles(page)).toHaveText(['Dune', 'Emma', 'Faust']);
    await expect.poll(() => exists('Library/Reading/Faust.md')).toBe(true);
    expect(await exists('Library/Faust.md')).toBe(false);
    // Nothing rewrote the filter.
    expect(await read('Library/Reading.base')).toBe(base);
  });

  test('a filter Gumply cannot evaluate is skipped and named; a broken file is shown, never written', async ({ page, request, vault }) => {
    void vault;
    const odd = 'filters:\n  and:\n    - file.backlinks.length > 1\nviews:\n  - type: table\n    name: T\n';
    await writeVault(request, { ...PROJECT_FILES, 'Odd.base': odd, 'Broken.base': 'views: [\n' });
    await page.goto('/#/Odd.base');
    await expect(page.getByTestId('base-warning')).toContainText('file.backlinks.length > 1');
    await expect(titles(page)).toHaveCount(4);

    await page.goto('/#/Broken.base');
    await expect(page.getByTestId('base-broken')).toBeVisible();
    expect(await read('Broken.base')).toBe('views: [\n');
    expect(await read('Odd.base')).toBe(odd);
  });

  test('![[X.base#View]] in a page shows that view live; the line stays byte-exact; Open opens the base', async ({ page, request, vault }) => {
    void vault;
    const home = 'Intro\n\n![[Tasks.base#All tasks]]\n\nAfter\n';
    await writeVault(request, { ...PROJECT_FILES, 'Home.md': home });
    await page.goto('/#/Home');
    const embed = page.getByTestId('base-embed');
    await expect(embed.getByTestId('base-embed-title')).toContainText('Tasks');
    await expect(embed.getByTestId('base-embed-title')).toContainText('All tasks');
    await expect(embed.locator('.base-title-text')).toHaveText(['Beta', 'Alpha', 'Gamma']);

    // An edit elsewhere in the page keeps the embed line as written.
    await page.getByTestId('editor-content').getByText('After').click();
    await page.keyboard.press('End');
    await page.keyboard.type(' words');
    await expect.poll(() => read('Home.md'), { timeout: 8_000 }).toBe('Intro\n\n![[Tasks.base#All tasks]]\n\nAfter words\n');

    await embed.getByTestId('base-embed-open').click();
    await expectPageTitle(page, 'Tasks');
    await expect(page.getByTestId('base-page')).toBeVisible();
  });

  test('an embedded base knows this: the page it sits in', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, {
      'Hub.md': 'Hub\n\n![[Linked.base]]\n',
      'Linked.base': "filters: 'file.hasLink(this.file)'\nviews:\n  - type: table\n    name: Linking here\n",
      'Notes/One.md': 'See [[Hub]]\n',
      'Notes/Two.md': 'Not linked\n',
      'Notes/Three.md': 'Also [[Hub|the hub]]\n',
    });
    await page.goto('/#/Hub');
    await expect(page.getByTestId('base-embed').locator('.base-title-text')).toHaveText(['One', 'Three']);
  });

  test('/database makes a database view of the page\'s sub-pages and embeds it', async ({ page, request, vault }) => {
    void vault;
    await vault.seed([{ title: 'Planning', content: 'Plans' }]);
    await page.goto('/#/Planning');
    await page.getByTestId('editor-content').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/database');
    await expect(page.getByTestId('slash-menu-item-database')).toContainText('Database view');
    await page.keyboard.press('Enter');
    const embed = page.getByTestId('base-embed');
    await expect(embed.getByTestId('base-embed-title')).toContainText('Untitled database');
    await expect.poll(() => exists('Planning/Untitled database.base')).toBe(true);
    expect(await read('Planning/Untitled database.base')).toContain('file.inFolder("Planning")');
    await expect.poll(async () => (await api.getPage(request, 'Planning')).content, { timeout: 8_000 }).toBe(
      'Plans\n\n![[Untitled database.base]]',
    );
  });

  test('Cmd+K offers Create database view “X”', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, PROJECT_FILES);
    await page.goto('/#/Projects/Alpha');
    await expectPageTitle(page, 'Alpha');
    await page.keyboard.press('ControlOrMeta+k');
    await page.keyboard.type('Reading list');
    const row = page.getByTestId('search-create-base');
    await expect(row).toHaveText('Create database view “Reading list”');
    await row.click();
    await expect(page.getByTestId('base-page')).toBeVisible();
    await expectPageTitle(page, 'Reading list');
    await expect.poll(() => exists('Reading list.base')).toBe(true);
  });

  test('cells write the page\'s frontmatter, only the touched line (spec/api v1.12)', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, PROJECT_FILES);
    await page.goto('/#/Projects/Tasks.base');
    await expect(titles(page)).toHaveText(['Beta', 'Alpha', 'Gamma']);

    // Text: click, type, Enter.
    await page.getByTestId('base-cell-Projects/Alpha-note.status').click();
    const status = page.getByTestId('base-cell-editor-Projects/Alpha-note.status').locator('input');
    await status.fill('Doing');
    await status.press('Enter');
    await expect(page.getByTestId('base-cell-Projects/Alpha-note.status')).toHaveText('Doing');
    await expect.poll(() => read('Projects/Alpha.md')).toBe('---\nstatus: Doing\ndue: 2026-12-01\nestimate: 3\n---\nAlpha\n');

    // Number.
    await page.getByTestId('base-cell-Projects/Gamma-note.estimate').click();
    const estimate = page.getByTestId('base-cell-editor-Projects/Gamma-note.estimate').locator('input');
    await estimate.fill('8');
    await estimate.press('Enter');
    await expect.poll(() => read('Projects/Gamma.md')).toBe('---\nstatus: Done\nestimate: 8\n---\nGamma\n');

    // Date: re-sorts the table (sorted by due).
    await page.getByTestId('base-cell-Projects/Beta-note.due').click();
    await pickDate(page, page.getByTestId('base-cell-editor-Projects/Beta-note.due'), '2026-12-20');
    await expect(titles(page)).toHaveText(['Alpha', 'Beta', 'Gamma']);
    await expect.poll(() => read('Projects/Beta.md')).toBe('---\nstatus: Doing\ndue: 2026-12-20\nestimate: 5\n---\nBeta\n');
    // The base file itself is untouched.
    expect(await read('Projects/Tasks.base')).toBe(TASKS_BASE);
  });

  test('+ New fills in what the view\'s "is" filter needs, so the row stays visible', async ({ page, request, vault }) => {
    void vault;
    await writeVault(request, {
      ...PROJECT_FILES,
      'Projects/Doing.base': 'filters:\n  and:\n    - file.inFolder("Projects")\nviews:\n  - type: table\n    name: Doing\n    filters:\n      and:\n        - status == "Doing"\n    order:\n      - file.name\n      - status\n',
    });
    await page.goto('/#/Projects/Doing.base');
    await expect(titles(page)).toHaveText(['Beta']);
    await page.getByTestId('base-new-row').click();
    const title = page.locator('[data-testid^="base-title-input-"]');
    await title.fill('Epsilon');
    await title.press('Enter');
    await expect(titles(page)).toHaveText(['Beta', 'Epsilon']);
    await expect.poll(() => read('Projects/Epsilon.md')).toContain('status: Doing\n');
  });
});
