import type { BaseValue, BaseViewResult, Page, PageMeta } from "@gumply/core";
import { describe, expect, it } from "vitest";
import { buildPageHtml, exportFileName, MAX_BASE_ROWS, pageRule, siblingHref, unescapeHtml, type ExportSource } from "../src/export/html-export.js";
import { display } from "../src/bases/TableView.js";

const meta = (id: string, kind: PageMeta["kind"] = "page"): PageMeta =>
  ({ id, title: id.split("/").pop()!.replace(/\.(canvas|base)$/, ""), kind, parentId: null, updated: "2026-11-22T10:00:00.000Z", created: "2026-11-22T10:00:00.000Z" }) as PageMeta;

const page = (id: string, content: string, extra: Partial<Page> = {}): Page => ({ ...meta(id), content, ...extra }) as Page;

/** A source over an in-memory vault; records every file it was asked for. */
function source(files: Record<string, string>, pages: Page[], extra: Partial<ExportSource> = {}) {
  const asked: string[] = [];
  const all: PageMeta[] = [...pages.map((item) => meta(item.id)), meta("Map.canvas", "whiteboard"), meta("Work/Tasks.base", "base")];
  const value: ExportSource = {
    pages: all,
    loadPage: async (id) => pages.find((item) => item.id === id) ?? null,
    resolveFile: async (link) => Object.keys(files).find((path) => path === link || path.endsWith(`/${link}`)) ?? null,
    loadFile: async (path) => {
      asked.push(path);
      return files[path] ? { mime: "image/png", base64: files[path]! } : null;
    },
    runBase: async () => null,
    formatValue: (value) => (value === null || value === undefined ? "" : String(value)),
    highlight: async (language, code) => (language === "js" ? `<span class="hljs-keyword">${code.slice(0, 5)}</span>${code.slice(5).replace(/</g, "&lt;")}` : null),
    css: "body{}",
    t: (key, vars) => `${key}${vars ? `(${Object.values(vars).join(",")})` : ""}`,
    language: "en",
    ...extra,
  };
  return { value, asked };
}

const options = { theme: "light" as const, links: "text" as const };

describe("HTML export (G1)", () => {
  it("is one document: CSP, no script, the title, the stylesheet, the theme", async () => {
    const root = page("Notes/Plan", "Hello **world**");
    const html = await buildPageHtml(root, source({}, [root]).value, { theme: "dark", links: "text" });
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<html lang="en" data-theme="dark">');
    expect(html).toContain(`content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'; script-src 'none'`);
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("<title>Plan</title>");
    expect(html).toContain("<style>body{}</style>");
    expect(html).toContain("<strong>world</strong>");
  });

  it("inlines vault images as data URIs, once each; missing and web images become notes", async () => {
    const root = page("Notes/Plan", "![[pic.png]]\n\n![[pic.png|120]]\n\n![](../att/b.png)\n\n![[gone.png]]\n\n![web](https://example.com/x.png)");
    const { value, asked } = source({ "att/pic.png": "AAAA", "att/b.png": "BBBB" }, [root]);
    const html = await buildPageHtml(root, value, options);
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('width="120"');
    expect(html).toContain('src="data:image/png;base64,BBBB"');
    expect(asked.filter((path) => path === "att/pic.png")).toHaveLength(1);
    expect(html).toContain('export.missingImage(gone.png)');
    expect(html).toContain('export.remoteImage(https://example.com/x.png)');
    expect(html).not.toContain("https://example.com/x.png\"");
    expect(html).not.toMatch(/src="(?!data:)/);
  });

  it("highlights code, keeps math and Mermaid as source, inlines callout icons, opens folded callouts", async () => {
    const root = page("P", "```js\nconst a = 1 < 2;\n```\n\n```mermaid\ngraph TD; A-->B\n```\n\n$E = mc^2$\n\n> [!warning]- Careful\n> Body");
    const html = await buildPageHtml(root, source({}, [root]).value, options);
    expect(html).toContain('<code class="language-js"><span class="hljs-keyword">const</span> a = 1 &lt; 2;');
    // No renderers in this source: math and diagrams keep their source.
    expect(html).toContain("graph TD; A--&gt;B");
    expect(html).toContain("E = mc^2");
    expect(html).toMatch(/<span class="callout-icon" aria-hidden="true"><svg viewBox="0 0 24 24"/);
    expect(html).not.toContain("callout-fold");
    expect(html).not.toContain("is-closed");
    expect(html).toContain("Careful");
  });

  it("math as MathML and diagrams as SVG through the renderers; a failed diagram keeps its source", async () => {
    const root = page("P", "Inline $a^2$ here.\n\n$$\nE = mc^2\n$$\n\n```mermaid\ngraph TD; A-->B\n```\n\n```mermaid\nnot a diagram\n```\n\nIt costs $5 and $10.");
    const themes: string[] = [];
    const html = await buildPageHtml(
      root,
      source({}, [root], {
        math: async (tex, display) => `<math${display ? ' display="block"' : ""}><mi>${tex}</mi></math>`,
        diagram: async (code, theme) => {
          themes.push(theme);
          return code.startsWith("graph") ? { svg: '<svg data-test="diagram"></svg>' } : { error: "Parse error" };
        },
      }).value,
      { theme: "dark", links: "text" },
    );
    expect(html).toContain("<math><mi>a^2</mi></math>");
    expect(html).toContain('<div class="math-block"><math display="block"><mi>E = mc^2</mi></math></div>');
    expect(html).toContain('<div class="export-diagram"><svg data-test="diagram"></svg></div>');
    expect(html).toContain("<pre><code>not a diagram</code></pre>");
    expect(themes).toEqual(["dark", "dark"]);
    // Prices stay text (the editor's own detection).
    expect(html).toContain("It costs $5 and $10.");
    expect(html).not.toContain("data-math");
    expect(html).not.toContain("data-mermaid");

    // Follow the system: both drawings, wrapped for the stylesheet.
    const both = await buildPageHtml(
      page("Q", "```mermaid\ngraph TD; A-->B\n```"),
      source({}, [root], { diagram: async (_code, theme) => ({ svg: `<svg data-theme="${theme}"></svg>` }) }).value,
      { theme: "system", links: "text" },
    );
    expect(both).toContain('<div class="export-diagram"><div class="diagram-light"><svg data-theme="light"></svg></div><div class="diagram-dark"><svg data-theme="dark"></svg></div></div>');
  });

  it("G2 print: light, text links, the light diagram only, and an @page rule for the paper", async () => {
    const other = page("Other", "x");
    const root = page("Plan", "See [[Other]].\n\n```mermaid\ngraph TD; A-->B\n```");
    const themes: string[] = [];
    const html = await buildPageHtml(
      root,
      source({}, [root, other], {
        diagram: async (_code, theme) => {
          themes.push(theme);
          return { svg: `<svg data-theme="${theme}"></svg>` };
        },
      }).value,
      { theme: "light", links: "files", print: { pageSize: "Letter", margins: "narrow", theme: "light" } },
    );
    expect(html).toContain('data-theme="light"');
    expect(html).toContain("@page { size: Letter; margin: 10mm; }");
    expect(html).toContain('<span class="wiki-link">Other</span>');
    expect(html).not.toContain("Other.html");
    expect(themes).toEqual(["light"]);
    expect(pageRule({ pageSize: "A4", margins: "normal", theme: "light" })).toBe("@page { size: A4; margin: 18mm; }");
  });

  it("links: plain text by default, or relative links to sibling .html files", async () => {
    const other = page("Work/Other", "x");
    const root = page("Notes/Plan", "See [[Other|the other]], [[Other#Goals]] and [[Nowhere]]");
    const text = await buildPageHtml(root, source({}, [root, other]).value, options);
    expect(text).toContain('<span class="wiki-link">the other</span>');
    expect(text).toContain('<span class="wiki-link is-unresolved">Nowhere</span>');
    expect(text).not.toContain(".html\"");
    const files = await buildPageHtml(root, source({}, [root, other]).value, { theme: "light", links: "files" });
    expect(files).toContain('<a class="wiki-link" href="Other.html">the other</a>');
    expect(files).toContain('href="Other.html#Goals"');
    expect(files).toContain('<span class="wiki-link is-unresolved">Nowhere</span>');
  });

  it("inlines page previews (with a loop guard), shows boards by name, snapshots database views", async () => {
    const inner = page("Inner", "## Goals\nShip it\n\n## Later\nNot this\n\n![[Plan]]");
    const root = page("Plan", "![[Inner#Goals]]\n\n![[Inner]]\n\n![[Map.canvas]]\n\n![[Work/Tasks.base#Board]]");
    const rows = Array.from({ length: MAX_BASE_ROWS + 3 }, (_, index) => ({ id: `Work/T${index}`, kind: "page", title: `T${index}`, updated: "", values: { "note.done": index === 0, "note.status": "Todo" } }));
    const result = { view: "Board", type: "table", columns: [{ id: "file.name", type: "file", editable: false }, { id: "note.status", type: "text", editable: true }, { id: "note.done", type: "checkbox", editable: true }], rows, total: rows.length, warnings: [] } as unknown as BaseViewResult;
    let askedView: string | undefined;
    const { value } = source({}, [root, inner], {
      runBase: async (_id, view) => {
        askedView = view;
        return { result, label: (id) => id.replace(/^note\./, "") };
      },
    });
    const html = await buildPageHtml(root, value, options);
    expect(html).toContain('<div class="export-embed-title">Inner › Goals</div>');
    expect(html).toContain("Ship it");
    expect(html.indexOf("Not this")).toBeGreaterThan(html.indexOf("Inner</div>"));
    expect(html).toContain('export.loopPage(Plan)');
    expect(html).toContain('<div class="export-board">export.board: Map</div>');
    expect(askedView).toBe("Board");
    expect(html).toContain("<th>status</th>");
    expect(html).toContain('<td class="is-check">☑</td>');
    expect(html.match(/<tr>/g)!.length).toBe(MAX_BASE_ROWS + 1);
    expect(html).toContain('export.moreRows(3)');
  });

  it("database snapshots show dates and links as the table does (display / formatDateValue)", async () => {
    const root = page("Plan", "![[Work/Tasks.base]]");
    const rows = [{ id: "Work/T1", kind: "page", title: "T1", updated: "", values: { "note.due": "2026-11-21", "note.owner": "[[People/Ann|Ann]]" } }];
    const result = { view: "Table", type: "table", columns: [{ id: "file.name", type: "file", editable: false }, { id: "note.due", type: "date", editable: true }, { id: "note.owner", type: "text", editable: true }], rows, total: 1, warnings: [] } as unknown as BaseViewResult;
    const { value } = source({}, [root], {
      runBase: async () => ({ result, label: (id) => id.replace(/^note\./, "") }),
      formatValue: (cell, type) => display((cell ?? null) as BaseValue, type),
    });
    const html = await buildPageHtml(root, value, options);
    expect(html).toContain("<td>Nov 21, 2026</td>");
    expect(html).not.toContain("2026-11-21");
    expect(html).toContain("<td>Ann</td>");
  });

  it("colour spans become colours, safely; other HTML in a page stays text", async () => {
    const root = page("P", '<span style="color: var(--color-red);">red</span> and <span style="background-color: rgba(var(--color-blue-rgb), 0.2);">blue</span> and <span style="color: url(x)">bad</span> <img src=x onerror=alert(1)>');
    const html = await buildPageHtml(root, source({}, [root]).value, options);
    expect(html).toContain('<span class="md-color" style="color: var(--color-red)">red</span>');
    expect(html).toContain('<span class="md-bg-color" style="background-color: rgba(var(--color-blue-rgb), 0.2)">blue</span>');
    expect(html).toContain("&lt;span style=&quot;color: url(x)&quot;&gt;bad");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("colour spans around a link, a wikilink or markup become styled text, never source", async () => {
    const other = page("Other", "x");
    const background = 'style="background-color: rgba(var(--color-blue-rgb), 0.2);"';
    const text = 'style="color: var(--color-red);"';
    const root = page(
      "P",
      [
        `Some text <span ${background}>[A link](https://example.com)</span>`,
        "",
        `<span ${background}>[[Other]]</span>`,
        "",
        `<span ${text}>[pink link](https://example.com)</span>`,
        "",
        `[<span ${text}>coloured label</span>](https://example.com)`,
        "",
        `<span ${text}>**bold in colour**</span>`,
      ].join("\n"),
    );
    const html = await buildPageHtml(root, source({}, [root, other]).value, options);
    // The exact span source never survives as escaped text.
    expect(html).not.toContain("&lt;span");
    expect(html).not.toContain("--color-blue-rgb), 0.2);&quot;&gt;");
    // A highlight around a Markdown link wraps the anchor.
    expect(html).toMatch(/<span class="md-bg-color" style="background-color: rgba\(var\(--color-blue-rgb\), 0.2\)"><a href="https:\/\/example\.com"[^>]*>A link<\/a><\/span>/);
    // A highlight around a wikilink wraps the page link.
    expect(html).toMatch(/<span class="md-bg-color"[^>]*><span class="wiki-link">Other<\/span><\/span>/);
    // Text colour on a link's label, and around bold markup.
    expect(html).toContain('<span class="md-color" style="color: var(--color-red)"><a href="https://example.com"');
    expect(html).toContain('<span class="md-color" style="color: var(--color-red)">coloured label</span>');
    expect(html).toContain('<span class="md-color" style="color: var(--color-red)"><strong>bold in colour</strong></span>');
  });

  it("a colour span that is never closed stays plain text (never raw markup)", async () => {
    const root = page("P", '<span style="background-color: rgba(var(--color-blue-rgb), 0.2);">open only');
    const html = await buildPageHtml(root, source({}, [root]).value, options);
    expect(html).toContain("&lt;span");
    expect(html).not.toContain('<span class="md-bg-color"');
  });

  it("==marks== and #tags stay whole across a literal <…> in the text, even inside a colour span", async () => {
    const root = page(
      "P",
      [
        "==A <-> B== and ==press <Enter> now==",
        "",
        '<span style="background-color: rgba(var(--color-blue-rgb), 0.2);">==press <Enter> now==</span>',
      ].join("\n"),
    );
    const html = await buildPageHtml(root, source({}, [root]).value, options);
    expect(html).toContain("<mark>A &lt;-&gt; B</mark>");
    expect(html).toContain("<mark>press &lt;Enter&gt; now</mark>");
    expect(html).toMatch(/<span class="md-bg-color"[^>]*><mark>press &lt;Enter&gt; now<\/mark><\/span>/);
    expect(html).not.toContain("==A");
    expect(html).not.toContain("now==");
  });

  it("image blocks (v1.5): exact gallery/carousel export as .md-gallery/.md-carousel; near misses stay callouts", async () => {
    const root = page(
      "P",
      [
        "> [!gallery] Weekend",
        "> ![[a.png]]",
        "> ![A caption|300](attachments/b.png)",
        "",
        "> [!carousel] Trip",
        "> ![[a.png]]",
        "",
        "> [!Gallery]",
        "> ![[a.png]]",
        "",
        "> [!gallery]",
        "> a paragraph",
      ].join("\n"),
    );
    const html = await buildPageHtml(root, source({ "att/a.png": "AAAA", "attachments/b.png": "BBBB" }, [root]).value, options);
    expect(html.match(/class="md-gallery"/g)?.length).toBe(1);
    expect(html.match(/class="md-carousel"/g)?.length).toBe(1);
    expect(html).toContain('<div class="md-gallery" data-image-block-label="Weekend">');
    expect(html).toMatch(/<div class="md-gallery"[^>]*>[\s\S]*src="data:image\/png;base64,AAAA"/);
    expect(html).toMatch(/<div class="md-gallery"[^>]*>[\s\S]*src="data:image\/png;base64,BBBB"/);
    const galleryHtml = html.slice(html.indexOf('class="md-gallery"'), html.indexOf('class="md-carousel"'));
    // One paragraph per image line, so the gallery grid can place each tile.
    expect(galleryHtml.match(/<p>/g)?.length).toBe(2);
    expect(html).toContain('<div class="md-image-block-title">Weekend</div>\n<div class="md-gallery"');
    // A capitalised type and a body paragraph stay ordinary callouts.
    expect(html).toContain('data-callout="Gallery"');
    expect(html).toContain('data-callout="gallery"');
  });

  it("G2 print: the chosen theme is kept; a dark export keeps the dark theme", async () => {
    const other = page("Other", "x");
    const root = page("Plan", "See [[Other]]");
    const dark = await buildPageHtml(root, source({}, [root, other]).value, { theme: "dark", links: "text", print: { pageSize: "A4", margins: "normal", theme: "dark" } });
    expect(dark).toContain('<html lang="en" data-theme="dark">');
    expect(dark).toContain("@page { size: A4; margin: 18mm; }");
    // Printing still writes links as text.
    expect(dark).toContain('<span class="wiki-link">Other</span>');
    expect(dark).not.toContain("Other.html");
    const light = await buildPageHtml(root, source({}, [root, other]).value, { theme: "light", links: "files", print: { pageSize: "A4", margins: "normal", theme: "light" } });
    expect(light).toContain('data-theme="light"');
    expect(light).toContain('<span class="wiki-link">Other</span>');
  });

  it("columns (#d93qerr7): a 30/70 row exports as side-by-side columns with their shares", async () => {
    const root = page("P", ':::: {.columns}\n::: {.column width="30%"}\n## Left\n:::\n::: {.column}\nRight **bold**\n:::\n::::\n\n::: note\nnot columns\n:::');
    const html = await buildPageHtml(root, source({}, [root]).value, options);
    expect(html).toContain(
      '<div class="md-columns">\n<div class="md-column" style="flex: 30 1 0">\n<h2>Left</h2>\n</div>\n<div class="md-column" style="flex: 70 1 0">\n<p>Right <strong>bold</strong></p>\n</div>\n</div>',
    );
    // No fence text left over; a near miss stays text.
    expect(html).not.toContain(":::: {.columns}");
    expect(html).toContain("::: note");
  });

  it("display math inside a column (#8uqd657j) exports as a math block, in both forms", async () => {
    const root = page("P", ":::: {.columns}\n::: {.column}\n$$\n\\sum_i i\n$$\n:::\n::: {.column}\n$$x^2$$\n:::\n::::");
    const html = await buildPageHtml(
      root,
      source({}, [root], { math: async (tex, display) => `<math${display ? ' display="block"' : ""}><mi>${tex}</mi></math>` }).value,
      options,
    );
    expect(html).toContain('<div class="math-block"><math display="block"><mi>\\sum_i i</mi></math></div>');
    expect(html).toContain('<div class="math-block"><math display="block"><mi>x^2</mi></math></div>');
    expect(html).not.toContain("$");
  });

  it("the page frame: icon, cover image, background tint, properties", async () => {
    const root = page("P", "Body", {
      icon: "🚀",
      fileLinks: {},
      properties: [
        { key: "cover", type: "text", value: "[[cover.png]]", editable: true },
        { key: "background", type: "text", value: "green", editable: true },
        { key: "status", type: "text", value: "Doing", editable: true },
        { key: "done", type: "checkbox", value: true, editable: true },
      ],
    } as Partial<Page>);
    const html = await buildPageHtml(root, source({ "att/cover.png": "CCCC" }, [root]).value, options);
    expect(html).toContain('<div class="export-cover"><img src="data:image/png;base64,CCCC"');
    expect(html).toContain('class="export has-tint" style="--page-tint-rgb: var(--color-green-rgb)"');
    expect(html).toContain('<span class="export-icon">🚀</span>');
    expect(html).toContain("<tr><th>status</th><td>Doing</td></tr>");
    expect(html).toContain("<tr><th>done</th><td>☑</td></tr>");
    expect(html).not.toContain("<th>cover</th>");
  });

  it("a gradient background exports as a wash, and the include toggle can drop it", async () => {
    const root = page("P", "Body", {
      fileLinks: {},
      properties: [{ key: "background", type: "text", value: "gradient:ocean", editable: true }],
    } as Partial<Page>);
    const html = await buildPageHtml(root, source({}, [root]).value, options);
    expect(html).toContain('class="export has-wash"');
    expect(html).toContain("--page-wash: linear-gradient(120deg, rgba(var(--color-blue-rgb), 0.12), rgba(var(--color-cyan-rgb), 0.12))");

    const without = await buildPageHtml(root, source({}, [root]).value, { ...options, background: false });
    expect(without).toContain('class="export"');
    expect(without).not.toContain("has-wash");
    expect(without).not.toContain("--page-wash");
  });

  it("print excludes the background by default and keeps it when ticked", async () => {
    const root = page("P", "Body", {
      fileLinks: {},
      properties: [{ key: "background", type: "text", value: "gradient:135,#112233,#445566", editable: true }],
    } as Partial<Page>);
    const print = { pageSize: "A4" as const, margins: "normal" as const, theme: "light" as const };
    const off = await buildPageHtml(root, source({}, [root]).value, { ...options, print });
    expect(off).not.toContain("has-wash");
    const on = await buildPageHtml(root, source({}, [root]).value, { ...options, print: { ...print, background: true } });
    expect(on).toContain('class="export has-wash keep-background"');
    expect(on).toContain("135deg");
  });

  it("helpers: sibling links by downloaded file name, safe file names, unescaping", () => {
    expect(siblingHref("Other")).toBe("Other.html");
    expect(siblingHref("Deep note")).toBe("Deep%20note.html");
    expect(siblingHref("Q1: plan?")).toBe("Q1%20plan.html");
    expect(siblingHref("Café #2")).toBe("Caf%C3%A9%20%232.html");
    expect(exportFileName('Q1: plan / "draft"')).toBe("Q1 plan draft.html");
    expect(exportFileName("")).toBe("Page.html");
    expect(unescapeHtml("&lt;a&gt; &amp;amp; &quot;")).toBe('<a> &amp; "');
  });
});
