import fs from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { api, expect, test } from './fixtures';
import { E2E_VAULT } from './support/env';

/**
 * #54prcupx (D37): blocks that touch in the file (no blank line between them)
 * still touch after an edit elsewhere. @opus-hunter's 17 shapes from the v0.7
 * gate hunt, plus the same inside a quote and a callout.
 */

const file = () => path.join(E2E_VAULT, 'Gaps.md');

async function open(page: Page, request: Parameters<typeof api.listPages>[0], text: string) {
  await fs.writeFile(file(), text);
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Gaps');
  await page.goto('/#/Gaps');
  await expect(page.getByTestId('editor-content')).toBeVisible();
}

async function saved(page: Page) {
  await expect(page.getByTestId('save-status')).toHaveAttribute('data-state', 'saved', { timeout: 10_000 });
}

async function editTarget(page: Page) {
  await page.getByTestId('editor-content').getByText('Target paragraph.', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' X');
  await saved(page);
}

const SHAPES: Record<string, string> = {
  'heading → text': '## Heading\nText right under the heading.',
  'heading → list': '## Heading\n- item\n- item two',
  'heading → ordered list': '## Heading\n1. one\n2. two',
  'heading → quote': '## Heading\n> quoted',
  'heading → callout': '## Heading\n> [!note] Title\n> body',
  'heading → code': '## Heading\n```js\nconst a = 1;\n```',
  'heading → table': '## Heading\n| a | b |\n| - | - |\n| 1 | 2 |',
  'heading → rule': '## Heading\n***',
  'heading → heading': '# Title\n## Sub',
  'text → heading': 'Some text\n## Heading',
  'text → quote': 'Some text\n> quoted',
  'text → code': 'Some text\n```\ncode\n```',
  'list → heading': '- a\n- b\n## Heading',
  'list → quote': '- a\n- b\n> quoted',
  'quote → heading': '> quoted\n## Heading',
  'code → heading': '```\ncode\n```\n## Heading',
  'rule → heading': '***\n## Heading',
  'bullets → ordered': '- a\n1. b',
  'ordered → bullets': '1. a\n- b',
  'real note: 10. then bullet': '10. Ten\n- Mixed item',
  'inside a quote': '> ## Heading\n> Text under it\n> - item',
  'inside a callout': '> [!tip] Tips\n> ## Heading\n> Text under it',
  'html block → heading': '<div>html</div>\n\n## After html',
  // #q7ajxdr4 (@opus-hunter's rc.1 gate): an ordered list right before a
  // bullet list that also holds a task (split into bullet + task lists).
  'ordered → mixed bullets and task (i2)': '1. a\n- c\n- [ ] d',
  'two ordered → mixed bullets and task (i3)': '1. a\n2. b\n- c\n- [ ] d',
  'ordered 1/10 → mixed list with a nested item (i4)': '1. a\n10. b\n- c\n- [ ] d\n\t- e',
  'ordered 1/10 → bullets (i1)': '1. a\n10. b\n- c',
  'ordered → bullet with a nested item (i5)': '1. a\n- c\n\t- nested',
  'ordered → task first, then a bullet': '1. a\n- [ ] d\n- c',
  // @lead's review: setext headings stay setext, with text right under them.
  'setext = → text': 'Title\n===\nText under it.',
  'setext - → text': 'Sub\n---\nText under it.',
  'long setext underline → text': 'Title\n=========\nText under it.',
  // @opus-hunter: a one-character underline is kept too.
  'one-character setext - → text': 'Sub heading\n-\nText under.',
  'one-character setext = → text': 'Main heading\n=\nText under.',
  // D21: extra empty lines between blocks are kept exactly.
  'two blank lines between blocks': '## Heading\n\n\nText after two blank lines.',
  'two blank lines, then touching blocks': 'First\n\n\n## Heading\nText',
  // Not a table in the source (a table can't interrupt a paragraph): raw text.
  'table-like lines right under a paragraph': 'Text\n| a | b |\n| - | - |\n| 1 | 2 |',
  // #6rbi25wy: H4–H6 are headings too, kept byte-exact (they used to save as plain text).
  'h4 alone': '#### Deep heading',
  'h4 → text': '#### Deep heading\nText right under it.',
  'h5 → h6 → text': '##### Five\n###### Six\nTouching text under six.',
  'h1 → h2 → h3 → h4': '# One\n## Two\n### Three\n#### Four',
  'h6 → list': '###### Six\n- item',
  'text → h5': 'Some text\n##### Five',
  'h4 inside a quote': '> #### Quoted four\n> text',
  // ATX closing sequences stay as written, at every level.
  'closed h2': '## Closed two ##',
  'closed h4, uneven': '#### Closed four #######',
  'closed h6 → text': '###### Six ###\nText under six.',
  'closed h3 in a quote': '> ### Quoted ###\n> text',
  'a # that is part of the title': '## Learn C#',
  // All of a heading's bytes, as read (#6rbi25wy): spaces after the hashes, empty headings, indent.
  'extra spaces after the hashes': '####   Extra spaces',
  'a tab after the hash': '#\tTab after',
  'closed with extra spaces': '> ##   Quoted spaces ##\n> text',
  'empty h1': '#',
  'empty h4 with its space': '#### ',
  'empty heading that is only a closing': '### ###',
  'indented heading': '   ## Indented two',
  'a closing that is the whole title': '# Issue #',
};

test.describe('touching blocks stay touching (#54prcupx)', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    test(name, async ({ page, request, vault }) => {
      void vault; // resets the vault before and after
      const text = `${shape}\n\nTarget paragraph.\n`;
      await open(page, request, text);
      await editTarget(page);
      expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
    });
  }

  test('# Title right after the frontmatter, with text under it', async ({ page, request, vault }) => {
    void vault;
    const text = '---\nstatus: draft\n---\n# Title\nIntro line.\n\nTarget paragraph.\n';
    await open(page, request, text);
    await editTarget(page);
    expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
  });

  test('a paragraph typed under a heading gets the normal blank line', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, '## Heading\nText under it.\n');
    await page.getByTestId('editor-content').getByText('Text under it.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('New paragraph.');
    await saved(page);
    await expect.poll(() => fs.readFile(file(), 'utf8')).toBe('## Heading\nText under it.\n\nNew paragraph.\n');
  });

  test('turning the heading into text brings the blank line back, so the file never merges', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, '## Heading\nText under it.\n');
    await page.getByTestId('editor-content').locator('h2').click();
    // Mod+Alt+0 turns the heading into a paragraph.
    await page.keyboard.press('Control+Alt+0');
    await expect(page.getByTestId('editor-content').locator('h2')).toHaveCount(0);
    await saved(page);
    const text = await fs.readFile(file(), 'utf8');
    expect(text).toBe('Heading\n\nText under it.\n');
  });
});

test.describe('H4–H6 are headings (#6rbi25wy)', () => {
  // @opus-hunter's rc.1 heading fixtures (h46a–h46d, h13c, sp), byte for byte; each ends in `Target paragraph.`.
  const FIXTURES: Record<string, string> = {
    h13c: "# Closed one #\n\n## Closed two ##\n\n### Closed three ###\nText.\n\nTarget paragraph.\n",
    h46a: "#### Deep heading\nText.\n\n##### Five\n###### Six\nTouching text under six.\n\nTarget paragraph.\n",
    h46b: "# One\n## Two\n### Three\n#### Four\n\nTarget paragraph.\n",
    h46c: "#### Closed ####\n\n##### Closed five #####\n\n###### Six ###\nText.\n\nSetext one\n===\n\nSetext two\n---\n\n####   Extra spaces\n\n#### \n\nTarget paragraph.\n",
    h46d: "- item\n#### Heading after list\n> quote\n\n##### Empty below\n\n######NoSpace is text\n\nTarget paragraph.\n",
    // sp.md: spaces and a tab after the opening hashes.
    sp: "#   Spaced one\n\n##  Spaced two\n\n###\tTabbed three\n\n#####   Spaced five ##\n\nTarget paragraph.\n",
  };
  for (const [name, text] of Object.entries(FIXTURES)) {
    test(`fixture ${name} comes back byte-exact after a far edit`, async ({ page, request, vault }) => {
      void vault;
      await open(page, request, text);
      await editTarget(page);
      expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
    });
  }

  test('they render as h4, h5, h6 and an edit elsewhere keeps every byte', async ({ page, request, vault }) => {
    void vault;
    const text = '# One\n\n#### Four\n\nBody four.\n\n##### Five\n\n###### Six\n\nTarget paragraph.\n';
    await open(page, request, text);
    const content = page.getByTestId('editor-content');
    await expect(content.locator('h4')).toHaveText('Four');
    await expect(content.locator('h5')).toHaveText('Five');
    await expect(content.locator('h6')).toHaveText('Six');
    await editTarget(page);
    expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
  });

  test('typing #### and a space makes an H4, saved as such', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 'Target paragraph.\n');
    await page.getByTestId('editor-content').getByText('Target paragraph.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('#### New four');
    await expect(page.getByTestId('editor-content').locator('h4')).toHaveText('New four');
    await saved(page);
    await expect.poll(() => fs.readFile(file(), 'utf8')).toBe('Target paragraph.\n\n#### New four\n');
  });
});

// #628e927t (@opus-hunter, v0.7.0): backslash escapes and math source stay as
// written after an edit elsewhere; new text is still escaped where it must be.
const ESCAPES: Record<string, string> = {
  'esc.md (escapes, snake_case, a quote with \\sum_{i})': "Plain a\\,b and c\\;d and \\$5.\n\nEscapes \\* \\_ \\# \\[ \\] \\\\ \\` stay.\n\nsnake_case_word and a_b_c here.\n\n> snake_case in a quote and \\sum_{i}\n\n- snake_case in a list and x_1_y\n\nPath C:\\Users\\name\\file and \\n literal.\n\nTarget paragraph.\n",
  // #ftx3awn7 (@opus-hunter): tabs inside text, and lazy quote lines.
  'tab.md (tabs inside text)': "Word\tafter a tab and two\t\ttabs.\n\n- item\twith tab\n\nTarget paragraph.\n",
  'lazy.md (lazy quote, callout and list lines)': "> quote line\nlazy continuation\nsecond lazy\n\n> [!note] Callout\n> body\nlazy in callout\n\n- item\nlazy in list\n\nTarget paragraph.\n",
  'nest.md (nested quotes written >>)': "> outer\n>> nested quote\n>> more\n> back\n\n>> starts nested\n\nTarget paragraph.\n",
  'indent.md (indented paragraphs)': "  Indented two at page start.\n\nPlain.\n\n   Indented three mid-file.\n\n## Heading\n  Indented right under a heading.\n\n## Heading two\n\n  Indented under a heading after a blank.\n\nSoft\n  indented continuation line.\n\n- item\n\n  Indented after a list (list continuation).\n\nTarget paragraph.\n",
  // #6wnxxk4y: a backslash ending a paragraph or list item stays single.
  'bs.md (trailing backslashes)': "Ends with a backslash\\\n\nHard break here\\\nnext line.\n\nMid \\ space and a\\b and C:\\dir\\\n\n- item ends\\\n\nTarget paragraph.\n",
  'm1.md (math shapes)': "Inline $x^2 + y_1$ and $$E = mc^2$$ in text, a price $5 and $6.\n\n$$\n\\int_0^1 f(x)\\,dx\n$$\nTouching text after math.\n\n$$ a \\neq b $$\n\n> $$\n> \\sum_{i=1}^n i\n> $$\n\n- item with $\\alpha$\n  $$\n  \\beta\n  $$\n\nEscaped \\$ dollar and `$code$`.\n\nTarget paragraph.\n",
};

test.describe('escapes, math source, tabs and lazy lines are kept (#628e927t, #ftx3awn7)', () => {
  for (const [name, text] of Object.entries(ESCAPES)) {
    test(name, async ({ page, request, vault }) => {
      void vault;
      expect(text).toContain('Target paragraph.');
      await open(page, request, text);
      await editTarget(page);
      expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
    });
  }

  test('a typed line ending in a backslash saves as typed and reads back the same (#6wnxxk4y)', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 'Target paragraph.\n');
    await page.getByTestId('editor-content').getByText('Target paragraph.', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' C:\\dir\\');
    await saved(page);
    await expect.poll(() => fs.readFile(file(), 'utf8')).toBe('Target paragraph. C:\\dir\\\n');
    await page.reload();
    await expect(page.getByTestId('editor-content')).toContainText('Target paragraph. C:\\dir\\');
  });

  test("a newly typed * or _ that could pair is still escaped; one that can't, isn't", async ({ page, request, vault }) => {
    void vault;
    await open(page, request, 'Target paragraph.\n');
    await page.getByTestId('editor-content').getByText('Target paragraph.', { exact: true }).click();
    await page.keyboard.press('End');
    // Typed text: the * pair would become emphasis on reload without escapes.
    await page.keyboard.type(' 2*3*4 and a_b and x_{i}');
    await saved(page);
    await expect.poll(() => fs.readFile(file(), 'utf8')).toBe('Target paragraph. 2\\*3\\*4 and a_b and x_{i}\n');
  });
});

test.describe('empty list items keep their trailing space (#54prcupx)', () => {
  const EMPTY: Record<string, string> = {
    'empty task': '## Tasks\n- [ ] \n',
    'empty done task': '- [x] \n- [ ] real\n',
    'empty bullet': '- \n- b\n',
    'no space stays a bullet': '- [ ]\n- b\n',
  };
  for (const [name, list] of Object.entries(EMPTY)) {
    test(name, async ({ page, request, vault }) => {
      void vault;
      const text = `${list}\nTarget paragraph.\n`;
      await open(page, request, text);
      // An empty task is a task in the editor too (a checkbox), as in Obsidian.
      const boxes = (list.match(/- \[[ x]\] /g) ?? []).length;
      await expect(page.getByTestId('editor-content').getByRole('checkbox')).toHaveCount(boxes);
      await editTarget(page);
      expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
    });
  }

  test('daily note from a template with an empty task: typing under Notes leaves the rest as it was', async ({ page, request, vault }) => {
    void vault;
    const pad = (value: number) => String(value).padStart(2, '0');
    const today = new Date();
    const day = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    const template = '## Tasks\n- [ ] \n\n## Notes\n';
    await fs.mkdir(path.join(E2E_VAULT, '.obsidian'), { recursive: true });
    await fs.mkdir(path.join(E2E_VAULT, 'Templates'), { recursive: true });
    await fs.writeFile(path.join(E2E_VAULT, '.obsidian', 'daily-notes.json'), JSON.stringify({ folder: 'Daily', format: 'YYYY-MM-DD', template: 'Templates/Day' }));
    await fs.writeFile(path.join(E2E_VAULT, 'Templates', 'Day.md'), template);
    await fs.writeFile(path.join(E2E_VAULT, 'Inbox.md'), 'Start\n');
    try {
      await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Templates/Day');
      await page.goto('/#/Inbox');
      await page.getByTestId('sidebar-today').click();
      await expect(page).toHaveURL(new RegExp(`#/Daily/${day}$`));
      const note = path.join(E2E_VAULT, 'Daily', `${day}.md`);
      expect(await fs.readFile(note, 'utf8')).toBe(template);
      const body = page.getByTestId('editor-content');
      await expect(body.getByRole('checkbox')).toHaveCount(1);

      await body.locator('h2', { hasText: 'Notes' }).click();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Typed line.');
      await saved(page);
      // Only the typed block is new (a new block gets its blank line).
      await expect.poll(() => fs.readFile(note, 'utf8')).toBe(`${template}\nTyped line.\n`);

      await page.reload();
      await expect(page.getByTestId('editor-content').getByRole('checkbox')).toHaveCount(1);
    } finally {
      // Other tests expect the default settings.
      await fs.rm(path.join(E2E_VAULT, '.obsidian'), { recursive: true, force: true });
    }
  });
});

// #he3ed9uz (@opus-hunter, v0.7.1): Markdown links to vault files keep their
// exact bytes (label, path, title, reference form) after an edit elsewhere.
const LINKS: Record<string, string> = {
  'mdlinks.md': "Plain [doc](Files/report.pdf) link.\n\nEncoded [doc2](Files/notes%20%232.pdf) link.\n\nMissing [gone](Files/nothere.pdf) link.\n\nAttach [att](attachments/a.pdf) link.\n\nWeb [site](https://example.com/a.pdf) link.\n\nPage [md page](Other.md) link.\n\nTarget paragraph.\n",
  'mdlinks2.md': "Title [doc](Files/report.pdf \"The report\") link.\n\nAngle [spaced](<Files/a b.docx>) link.\n\nAnchor [page two](Files/report.pdf#page=2) link.\n\nUpper [CAPS](FILES/REPORT.PDF) link.\n\nEmpty label [](Files/report.pdf) link.\n\nFormatted [**bold** label](Files/report.pdf) link.\n\nRef style [doc][r1] and [r1].\n\n[r1]: Files/report.pdf\n\n- list [item doc](Files/report.pdf)\n> quote [q doc](attachments/b.zip)\n\n| col |\n|---|\n| [cell doc](Files/report.pdf) |\n\nImage with title ![pic](Files/pic.png \"Pic title\") and linked image [![pic](Files/pic.png)](Files/report.pdf).\n\nAutolink <Files/report.pdf> stays text.\n\nTarget paragraph.\n",
  'hostile.md (refused and odd hrefs stay as written)': "Proto [proto](//evil.example/x) link.\n\nJs [js](javascript:alert(1)) link.\n\nCase [jscase](JaVaScRiPt:alert(1)) link.\n\nTab [jstab](java&#x09;script:alert(1)) link.\n\nSpace [jsspace]( javascript:alert(1)) link.\n\nData [data](data:text/html,<script>alert(1)</script>) link.\n\nVb [vb](vbscript:msgbox(1)) link.\n\nBackslash [bs](\\\\evil.example\\x) link.\n\nPage [page](Folder/Page.md) link.\n\nWeb [web](https://example.com/) link.\n\nFile [file](Files/report.pdf) link.\n\nRel file [relfile](Sub/../Files/report.pdf) link.\n\nTarget paragraph.\n",
  'schemes.md (obsidian:, zotero:, empty, mailto:, tel:)': "App [obs](obsidian://open?vault=v&file=Note) and [zot](zotero://select/items/ABC) and [none]() and [mail](mailto:a@b.example) and [tel](tel:+100).\n\nTarget paragraph.\n",
  'rel.md': "Rel [up](../Files/report.pdf) and [att up](../attachments/a.pdf).\n\nTarget paragraph.\n",
};

async function addLinkedFiles() {
  for (const name of ['Files/report.pdf', 'Files/notes #2.pdf', 'Files/a b.docx', 'Files/pic.png', 'attachments/a.pdf', 'attachments/b.zip']) {
    await fs.mkdir(path.dirname(path.join(E2E_VAULT, name)), { recursive: true });
    await fs.writeFile(path.join(E2E_VAULT, name), 'x');
  }
}

/** Put the caret `offset` characters into the link whose text is `label`, and type. */
async function typeInLink(page: Page, label: string, offset: number, typed: string) {
  const content = page.getByTestId('editor-content');
  await content.getByText('Target paragraph.', { exact: true }).click();
  await page.evaluate(
    ([text, at]) => {
      const link = [...document.querySelectorAll('.ProseMirror a')].find((a) => a.textContent === text)!;
      const range = document.createRange();
      range.setStart(link.firstChild!, Number(at));
      range.collapse(true);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    },
    [label, offset] as const,
  );
  await expect.poll(() => page.evaluate(() => window.getSelection()?.anchorNode?.parentElement?.tagName)).toBe('A');
  await page.keyboard.type(typed);
  await saved(page);
}

test.describe('Markdown file links keep their bytes (#he3ed9uz)', () => {
  for (const [name, text] of Object.entries(LINKS)) {
    test(`${name} comes back byte-exact after a far edit`, async ({ page, request, vault }) => {
      void vault;
      await addLinkedFiles();
      await open(page, request, text);
      await editTarget(page);
      expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
    });
  }

  test('they are live links in the editor (any folder, existing or missing)', async ({ page, request, vault }) => {
    void vault;
    await addLinkedFiles();
    await open(page, request, LINKS['mdlinks.md']!);
    const content = page.getByTestId('editor-content');
    await expect(content.locator('a', { hasText: 'doc2' })).toHaveAttribute('href', 'Files/notes%20%232.pdf');
    await expect(content.locator('a', { hasText: 'gone' })).toHaveAttribute('href', 'Files/nothere.pdf');
    await expect(content.getByTestId('file-attachment')).toHaveCount(1);
  });

  test('a click on a note link opens the note in the app; a file link opens the vault file', async ({ page, request, vault }) => {
    void vault;
    await addLinkedFiles();
    await fs.mkdir(path.join(E2E_VAULT, 'Folder'), { recursive: true });
    await fs.writeFile(path.join(E2E_VAULT, 'Folder', 'Page.md'), 'Linked note body.\n');
    await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Folder/Page');
    await open(page, request, 'See [the page](Folder/Page.md) and [the doc](Files/a%20b.docx) and [away](//example.com/x).\n\nTarget paragraph.\n');
    const content = page.getByTestId('editor-content');
    // `//host` is not a live link (it would leave the vault).
    await expect(content.locator('a', { hasText: 'away' })).toHaveCount(0);
    await page.evaluate(() => {
      const opened: string[] = [];
      (window as unknown as { __opened: string[] }).__opened = opened;
      window.open = ((url?: string | URL) => {
        opened.push(String(url));
        return null;
      }) as typeof window.open;
    });
    await content.locator('a', { hasText: 'the doc' }).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __opened: string[] }).__opened))
      .toEqual(['/api/files/Files/a%20b.docx']);
    await content.locator('a', { hasText: 'the page' }).click();
    await expect(page).toHaveURL(/#\/Folder\/Page$/);
    await expect(page.getByTestId('editor-content')).toContainText('Linked note body.');
  });

  test('an edited label keeps the destination as written; a changed reference name is written inline', async ({ page, request, vault }) => {
    void vault;
    const text = 'Title [doc](<Files/a b.docx> "The report") and ref [r1] here.\n\n[r1]: Files/report.pdf\n\nTarget paragraph.\n';
    await addLinkedFiles();
    await open(page, request, text);
    await typeInLink(page, 'doc', 1, 'Z');
    await expect.poll(() => fs.readFile(file(), 'utf8')).toBe(text.replace('[doc]', '[dZoc]'));
    // `[r1]` names its definition: once the label changes it can't stay a shortcut.
    await typeInLink(page, 'r1', 1, 'Q');
    await expect
      .poll(() => fs.readFile(file(), 'utf8'))
      .toBe(text.replace('[doc]', '[dZoc]').replace('ref [r1] here', 'ref [rQ1](Files/report.pdf) here'));
    await page.reload();
    await expect(page.getByTestId('editor-content').locator('a', { hasText: 'rQ1' })).toHaveAttribute('href', 'Files/report.pdf');
  });
});

// #2e82b7a7: an untouched block keeps its exact inline spelling too. Before this, only constructs
// with their own source attribute survived a save; an angle autolink inside a mark, `__bold__` and
// `_italic_` were canonicalised in blocks the user never touched.
const INLINE_FORMS: Record<string, string> = {
  'angle autolink in bold': '**<https://x.com>**\n\nTarget paragraph.\n',
  'angle autolink in italic': '*<https://x.com>*\n\nTarget paragraph.\n',
  'angle autolink in strike': '~~<https://x.com>~~\n\nTarget paragraph.\n',
  'angle autolink in highlight': '==<https://x.com>==\n\nTarget paragraph.\n',
  'underscore and star emphasis': '__bold__ and _italic_ and *also italic*\n\nTarget paragraph.\n',
  'escaped characters': 'Escapes \\* \\_ \\` \\[ \\] stay.\n\nTarget paragraph.\n',
  'escaped literal brackets': 'Not a link: \\[\\[Page\\]\\] stays.\n\nTarget paragraph.\n',
  'an angle autolink and bold in one line': 'a **<https://x.com>** and _b_ here\n\nTarget paragraph.\n',
  // format v1.5: a spoiler mark is inline, so block-source slices still apply to the paragraph.
  'inline spoiler': '||hidden **bold**|| stays\n\nTarget paragraph.\n',
};

test.describe('untouched inline spelling is kept (#2e82b7a7)', () => {
  for (const [name, text] of Object.entries(INLINE_FORMS)) {
    test(name, async ({ page, request, vault }) => {
      void vault;
      await open(page, request, text);
      await editTarget(page);
      expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
    });
  }
});

// #2e82b7a7: empty paragraphs must keep empty-lines.ts's contextual form; giving them a slice would
// freeze `&nbsp;`/blank and change the count on reload.
test('a run of two empty lines becomes three after inserting one and reloading (#2e82b7a7)', async ({ page, request, vault }) => {
  void vault;
  await fs.writeFile(file(), 'First\n\n\n\nSecond\n');
  await expect.poll(async () => (await api.listPages(request)).map((meta) => meta.id)).toContain('Gaps');
  await page.goto('/#/Gaps');
  const editor = page.getByTestId('editor-content');
  await expect(editor).toContainText('First');
  await editor.getByText('First', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await saved(page);
  await page.reload();
  await expect(editor).toContainText('First');
  const empties = await editor.locator(':scope > p').evaluateAll((paragraphs) => paragraphs.filter((p) => (p.textContent ?? '').trim() === '').length);
  expect(empties).toBe(3);
});

// #5m3rijrf: a block nested in a quote, list item or callout keeps its own bytes when a *different*
// block is edited. These are the non-canonical inline forms the top-level fix already covers; on
// main 17d912d6 nested blocks are still re-serialised on every save.
const NESTED: Record<string, string> = {
  'angle autolink in a quote': '> **<https://x.com>**\n\nTarget paragraph.\n',
  'underscore emphasis in a quote': '> __bold__ and _italic_ and *starred*\n\nTarget paragraph.\n',
  'escapes in a quote': '> a\\,b and \\$5 and snake_case\n\nTarget paragraph.\n',
  'tight bullet item': '- __bold__ item\n- _italic_ item\n\nTarget paragraph.\n',
  'task item': '- [ ] __bold__ todo\n- [x] _done_\n\nTarget paragraph.\n',
  'ordered item': '1. __bold__ one\n2. _italic_ two\n\nTarget paragraph.\n',
  'loose item with two paragraphs': '- first\n\n  __bold__ second\n\nTarget paragraph.\n',
  'two paragraphs in a quote': '> first paragraph\n>\n> __bold__ second\n\nTarget paragraph.\n',
  'nested quote written >>': '> outer\n>> __bold__ inner\n\nTarget paragraph.\n',
  'angle autolink in a callout': '> [!note] Note\n> __bold__ body\n\nTarget paragraph.\n',
  'mixed nested note': '> __bold__ quote\n\n- _italic_ item\n- [ ] **<https://x.com>** todo\n\n> [!tip] Tip\n> a\\,b body\n\nTarget paragraph.\n',
  'tight item with a fence and two hidden paragraphs': '- **same** text\n  ```\n  x\n  ```\n  same text\n\nTarget paragraph.\n',
  'realistic nested note': '> __bold__ quote\n> second quote line\n>\n> **<https://x.com>** last\n\n- _italic_ one\n- normal two\n- [ ] __bold__ todo\n- [x] _done_ todo\n\n1. first ordered\n2. __bold__ second\n\n- loose first\n\n  __bold__ loose second\n\n> [!note] Note\n> __bold__ body\n>\n> a\\,b sibling\n\n## Heading\n\nTarget paragraph.\n',
};

test.describe('nested blocks keep their own bytes (#5m3rijrf)', () => {
  for (const [name, text] of Object.entries(NESTED)) {
    test(name, async ({ page, request, vault }) => {
      void vault;
      await open(page, request, text);
      await editTarget(page);
      expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
    });
  }

  test('editing one paragraph in a quote leaves its sibling byte-identical', async ({ page, request, vault }) => {
    void vault;
    const text = '> __bold__ untouched\n>\n> Target paragraph.\n';
    await open(page, request, text);
    await editTarget(page);
    expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
  });

  test('editing one callout body paragraph leaves its sibling byte-identical', async ({ page, request, vault }) => {
    void vault;
    const text = '> [!note] Note\n> __bold__ untouched\n>\n> Target paragraph.\n';
    await open(page, request, text);
    await editTarget(page);
    expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('Target paragraph.', 'Target paragraph. X'));
  });

  test('editing one list item leaves the other items byte-identical', async ({ page, request, vault }) => {
    void vault;
    const text = '- __bold__ first\n- _italic_ second\n\nTarget paragraph.\n';
    await open(page, request, text);
    await page.getByTestId('editor-content').getByText('italic second', { exact: true }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' X');
    await saved(page);
    expect(await fs.readFile(file(), 'utf8')).toBe(text.replace('_italic_ second', '*italic* second X'));
  });
});

// #hk7x32zt (findings 2 and 5): one block whose text doesn't survive the HTML parse (a double space,
// a tab) must not switch byte safety off for the rest of the page, and the last paragraph's trailing
// spaces stay. On 17d912d6 the all-or-nothing registration drops every slice and all of them rewrite.
test.describe('one odd block does not disable byte safety (#hk7x32zt)', () => {
  const TEXT =
    'Some _under_ and __bold__ and *starred*.\n\n' +
    'Sentence one.  Sentence two\n\n' +
    'Word\tafter a tab\n\n' +
    'Last paragraph with trailing spaces   \n';
  // The last paragraph's trailing spaces are trimmed by `serializeNote` (the file contract: the
  // body ends with one newline and no trailing whitespace), so they are the one exception here;
  // keeping them is not a block-source decision. Everything before them must stay byte-exact.
  const UNTOUCHED = '\n\nSentence one.  Sentence two\n\nWord\tafter a tab\n\nLast paragraph with trailing spaces\n';

  test('a double space and a tab block only themselves; the last block keeps its trailing spaces', async ({ page, request, vault }) => {
    void vault;
    await open(page, request, TEXT);
    await page.getByTestId('editor-content').locator('p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' X');
    await saved(page);
    const savedText = await fs.readFile(file(), 'utf8');
    expect(savedText.endsWith(UNTOUCHED)).toBe(true);
    expect(savedText.slice(savedText.length - UNTOUCHED.length)).toBe(UNTOUCHED);
  });
});
