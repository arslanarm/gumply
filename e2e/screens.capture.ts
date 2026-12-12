import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, type Vault } from './fixtures';
import { API_URL } from './support/env';

const API_BASE = `${API_URL}/api`;

/**
 * Screenshot capture for review notes (not assertions and not pixel diffs).
 * Run with `npm run test:e2e:screens`; output: `test-results/screens/`.
 */
const SCREENS_DIR = fileURLToPath(new URL('../test-results/screens/', import.meta.url));
const THEME_KEY = 'gumply:theme';

const PAGES = [
  {
    title: 'Welcome',
    content: [
      '# Welcome to Gumply',
      '',
      'Gumply is a quiet place for notes: simple blocks, no clutter.',
      '',
      'Jump into [[Projects]] or read the latest [[Meeting notes]].',
      '',
      '- [ ] Create your first page',
      '- [x] Link two pages together',
      '',
      '> Notes stay as plain Markdown files on disk.',
    ].join('\n'),
  },
  {
    title: 'Projects',
    content: [
      '# Projects',
      '',
      'A short list with a link back to [[Welcome]].',
      '',
      '1. Ship the Q1 quality pass',
      '2. Review the graph',
      '',
      '```',
      'const status = "in progress";',
      '```',
    ].join('\n'),
  },
  {
    title: 'Spoilers',
    content: [
      '# Spoilers',
      '',
      'An inline ||hidden phrase|| stays in the file; click it to reveal.',
      '',
      '> [!spoiler]- Ending',
      '> The butler did it.',
    ].join('\n'),
  },
  {
    title: 'Meeting notes',
    content: [
      '# Meeting notes',
      '',
      '## Agenda',
      '',
      '- Visual quality bar',
      '- Attachments',
      '',
      'Back to [[Welcome]].',
    ].join('\n'),
  },
];

async function seed(vault: Vault) {
  // Parents before children; order also gives the tree several rows.
  await vault.seed(PAGES);
}

async function open(page: import('@playwright/test').Page, theme: 'light' | 'dark') {
  await page.addInitScript(
    ({ key, value }) => window.localStorage.setItem(key, value),
    { key: THEME_KEY, value: theme },
  );
  await page.goto('/');
  await expect(page.getByTestId('sidebar')).toBeVisible();
  // The app auto-opens the first root (alphabetically); pin Welcome for a
  // consistent editor screenshot with backlinks.
  await page.getByTestId('page-item-Welcome').click();
  await expect(page.getByTestId('editor')).toBeVisible();
  await expect(page.getByTestId('page-title')).toHaveText('Welcome');
}

async function shot(page: import('@playwright/test').Page, name: string) {
  await page.screenshot({ path: path.join(SCREENS_DIR, name), fullPage: true });
}

test.beforeAll(() => {
  rmSync(SCREENS_DIR, { recursive: true, force: true });
  mkdirSync(SCREENS_DIR, { recursive: true });
});

for (const theme of ['light', 'dark'] as const) {
  test(`key surfaces — ${theme}`, async ({ page, vault }) => {
    test.setTimeout(60_000);
    await seed(vault);
    await open(page, theme);

    // 01 — page + editor + sidebar + backlinks panel.
    await shot(page, `${theme}-01-editor.png`);

    // 02 — global graph, settled.
    await page.getByTestId('sidebar-graph').click();
    await expect(page.getByTestId('graph-canvas')).toBeVisible();
    await page.waitForTimeout(800);
    await shot(page, `${theme}-02-graph.png`);

    // 03 — quick switcher with results.
    await page.getByTestId('sidebar-search').click();
    await expect(page.getByTestId('quick-switcher')).toBeVisible();
    await page.keyboard.type('Pro');
    await expect(page.getByTestId('search-result-projects')).toBeVisible();
    await shot(page, `${theme}-03-search.png`);
    await page.keyboard.press('Escape');

    // 04 — a page with backlinks + the local graph panel.
    await page.getByTestId('page-item-Welcome').click();
    await page.getByTestId('local-graph-toggle').click();
    await expect(page.getByTestId('local-graph-canvas')).toBeVisible();
    await page.waitForTimeout(500);
    await shot(page, `${theme}-04-local-graph.png`);
  });

  test(`spoilers — ${theme}`, async ({ page, vault }) => {
    test.setTimeout(45_000);
    await seed(vault);
    await open(page, theme);
    await page.getByTestId('page-item-Spoilers').click();
    await expect(page.getByTestId('page-title')).toHaveText('Spoilers');
    const spoiler = page.getByTestId('editor-content').locator('.md-spoiler').first();
    await spoiler.click();
    await shot(page, `${theme}-07-spoilers.png`);
  });

  test(`empty states and 404 — ${theme}`, async ({ page, vault }) => {
    test.setTimeout(30_000);
    await vault.reset();
    await page.addInitScript(
      ({ key, value }) => window.localStorage.setItem(key, value),
      { key: THEME_KEY, value: theme },
    );

    await page.goto('/');
    await expect(page.getByTestId('empty-state')).toBeVisible();
    await expect(page.getByTestId('new-page-button')).toContainText('New page');
    await shot(page, `${theme}-05-empty.png`);

    await page.goto('/#/missing-page');
    await expect(page.getByTestId('page-not-found')).toBeVisible();
    await shot(page, `${theme}-06-404.png`);
  });
  test(`P2 polish surfaces — ${theme}`, async ({ page, vault }) => {
    test.setTimeout(60_000);
    await seed(vault);
    await open(page, theme);

    // Slash menu with block icons and scroll affordance.
    await page.getByTestId("new-page-button").click();
    await page.getByTestId("page-title-input").waitFor();
    await page.getByTestId("editor-content").waitFor();
    await page.waitForTimeout(250);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
    await page.keyboard.type("/");
    await expect(page.getByTestId("slash-menu")).toBeVisible();
    await page.waitForTimeout(180);
    await shot(page, `${theme}-07-slash-menu.png`);
    // #gdk8rv3n: a query keeps only the sections with a match, the best one picked.
    await page.keyboard.type("board");
    await expect(page.getByTestId("slash-menu-group-boards")).toBeVisible();
    await page.waitForTimeout(180);
    await shot(page, `${theme}-07b-slash-menu-search.png`);
    await page.keyboard.press("Escape");
    for (let index = 0; index < 6; index += 1) await page.keyboard.press("Backspace");

    // [[ menu with page/file icons.
    await page.keyboard.type("[[");
    await expect(page.getByTestId("link-menu")).toBeVisible();
    await page.waitForTimeout(180);
    await shot(page, `${theme}-08-link-menu.png`);
    await page.keyboard.press("Escape");

    // Toast with its icon, deleting a page that is not open.
    await page.getByTestId("page-item-Welcome").click();
    await page.locator('[data-testid="page-menu-button-meeting-notes"]').click();
    await page.locator('[data-testid="delete-page-meeting-notes"]').click();
    await expect(page.getByTestId("undo-toast")).toBeVisible();
    await page.waitForTimeout(180);
    await shot(page, `${theme}-09-toast.png`);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`Trash (#ppag3ugh) — ${theme}`, async ({ page, vault, request }) => {
    test.setTimeout(60_000);
    const [projects] = await vault.seed([{ title: 'Projects', icon: '📁' }]);
    const [plan] = await vault.seed([
      {
        title: 'Q1 plan',
        icon: '🗺️',
        parentId: projects.id,
        content: ['# Goals', '', 'Ship the **Trash view** and keep every file as plain Markdown.', '', '- [x] List deleted pages', '- [ ] Restore them where they were'].join('\n'),
      },
    ]);
    await vault.seed([{ title: 'Week 1', parentId: plan.id }, { title: 'Retro notes', parentId: plan.id }]);
    const [old] = await vault.seed([{ title: 'Old ideas', icon: '💡' }, { title: 'Welcome' }]);
    const board = await request.post(`${API_BASE}/boards`, { data: { title: 'Brainstorm' } });
    const boardId = ((await board.json()) as { meta: { id: string } }).meta.id;
    for (const id of [old.id, boardId, plan.id]) await request.delete(`${API_BASE}/pages/${encodeURIComponent(id)}`);

    await page.addInitScript(({ key, value }) => window.localStorage.setItem(key, value), { key: THEME_KEY, value: theme });
    await page.goto('/#trash');
    await expect(page.getByTestId('trash-item-Q1 plan')).toBeVisible();
    await page.getByTestId('trash-item-Q1 plan').locator('.trash-row').hover();
    await page.waitForTimeout(300);
    await shot(page, `${theme}-30-trash.png`);

    await page.getByTestId('trash-item-Q1 plan').getByRole('button', { name: /Q1 plan/ }).first().click();
    await expect(page.getByTestId('trashed-banner')).toBeVisible();
    await shot(page, `${theme}-31-trashed-page.png`);

    await page.getByTestId('sidebar-trash').click();
    await page.getByTestId('trash-empty').click();
    await expect(page.getByTestId('trash-confirm-dialog')).toBeVisible();
    await page.waitForTimeout(400);
    await shot(page, `${theme}-32-empty-trash-confirm.png`);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`Properties (#qw4pcm2h) — ${theme}`, async ({ page, vault }) => {
    test.setTimeout(60_000);
    await vault.seed([{ title: 'Anchor' }]);
    const { writeFileSync } = await import('node:fs');
    const { E2E_VAULT } = await import('./support/env');
    writeFileSync(
      path.join(E2E_VAULT, 'Launch plan.md'),
      [
        '---',
        'status: In progress',
        'owner: Ann',
        'priority: 2',
        'done: false',
        'due: 2026-12-24',
        'reviewers:',
        '  - Bo',
        '  - Chen',
        'tags:',
        '  - launch',
        '  - q4',
        '---',
        '',
        'Ship the **v0.7** release: properties, database views and templates.',
        '',
      ].join('\n'),
    );
    await page.addInitScript(({ key, value }) => window.localStorage.setItem(key, value), { key: THEME_KEY, value: theme });
    await page.goto('/#/Launch plan');
    await expect(page.getByTestId('property-row-status')).toBeVisible();
    await page.waitForTimeout(300);
    await shot(page, `${theme}-40-properties.png`);

    await page.getByTestId('property-key-priority').click();
    await expect(page.getByTestId('property-menu')).toBeVisible();
    await shot(page, `${theme}-41-property-menu.png`);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`Gallery (#6iqdzmnp) — ${theme}`, async ({ page, vault, request }) => {
    test.setTimeout(60_000);
    const palette = [
      ['#4f46e5', 400, 300],
      ['#0ea5e9', 300, 420],
      ['#10b981', 380, 260],
      ['#f59e0b', 360, 360],
      ['#ef4444', 320, 240],
      ['#8b5cf6', 300, 400],
      ['#ec4899', 420, 280],
      ['#14b8a6', 340, 300],
      ['#84cc16', 380, 220],
      // A tall strip and a panorama: the clamped tiles (80–640 px, object-fit cover).
      ['#64748b', 90, 520],
      ['#f97316', 960, 140],
    ] as const;
    const upload = async (index: number, name: string): Promise<string> => {
      const [colour, width, height] = palette[index]!;
      const body = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${colour}"/></svg>`;
      const response = await request.post(`${API_BASE}/attachments`, {
        multipart: { file: { name, mimeType: 'image/svg+xml', buffer: Buffer.from(body) } },
      });
      expect(response.ok()).toBeTruthy();
      return ((await response.json()) as { path: string }).path;
    };
    const images = [
      await upload(0, 'coast.svg'),
      await upload(1, 'summit.svg'),
      await upload(2, 'workshop.svg'),
      await upload(3, 'garden.svg'),
      await upload(4, 'studio.svg'),
      await upload(5, 'route.svg'),
      await upload(6, 'market.svg'),
      await upload(7, 'harbour.svg'),
      await upload(8, 'meadow.svg'),
      await upload(9, 'tower.svg'),
      await upload(10, 'panorama.svg'),
    ];
    await vault.seed([
      { title: 'Trips', content: `# Trips\n\n![[${images[0]}]]\n\n![[${images[1]}]]\n\n![[${images[5]}]]\n` },
      { title: 'Work', content: `# Work\n\n![[${images[2]}]]\n\n![[${images[4]}]]\n\n![[${images[8]}]]\n` },
      {
        title: 'Home',
        content: `# Home\n\n![[${images[3]}]]\n\n![[${images[6]}]]\n\n![[${images[7]}]]\n\n![[${images[9]}]]\n\n![[${images[10]}]]\n`,
      },
    ]);

    await page.addInitScript(({ key, value }) => window.localStorage.setItem(key, value), { key: THEME_KEY, value: theme });
    await page.goto('/#gallery');
    await expect(page.getByTestId('gallery-view')).toBeVisible();
    await expect(page.getByTestId('gallery-tile')).toHaveCount(11);
    await page.getByTestId('gallery-tile').first().hover();
    await page.waitForTimeout(400);
    await shot(page, `${theme}-50-gallery.png`);
  });
}
