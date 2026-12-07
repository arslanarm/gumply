/**
 * Byte fixture corpus, lifted from e2e/block-gaps.spec.ts (D37 shapes).
 * Used by the sync spike's corpus check: every page opens, one far edit, compare bytes.
 */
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

const FIXTURES: Record<string, string> = {
    h13c: "# Closed one #\n\n## Closed two ##\n\n### Closed three ###\nText.\n\nTarget paragraph.\n",
    h46a: "#### Deep heading\nText.\n\n##### Five\n###### Six\nTouching text under six.\n\nTarget paragraph.\n",
    h46b: "# One\n## Two\n### Three\n#### Four\n\nTarget paragraph.\n",
    h46c: "#### Closed ####\n\n##### Closed five #####\n\n###### Six ###\nText.\n\nSetext one\n===\n\nSetext two\n---\n\n####   Extra spaces\n\n#### \n\nTarget paragraph.\n",
    h46d: "- item\n#### Heading after list\n> quote\n\n##### Empty below\n\n######NoSpace is text\n\nTarget paragraph.\n",
    // sp.md: spaces and a tab after the opening hashes.
    sp: "#   Spaced one\n\n##  Spaced two\n\n###\tTabbed three\n\n#####   Spaced five ##\n\nTarget paragraph.\n",
  };

/** Full page texts of the corpus, with the target paragraph each test edits. */
export function byteFixturePages(): Array<[string, string]> {
  const pages: Array<[string, string]> = [];
  for (const [name, shape] of Object.entries(SHAPES)) pages.push([`shape: ${name}`, `${shape}\n\nTarget paragraph.\n`]);
  for (const [name, page] of Object.entries(ESCAPES)) pages.push([`escape: ${name}`, page]);
  for (const [name, page] of Object.entries(FIXTURES)) pages.push([`h46: ${name}`, page]);
  return pages;
}
