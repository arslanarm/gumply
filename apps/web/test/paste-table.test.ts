import { describe, expect, it } from "vitest";
import { pastedTablesToMarkdown, rowsToMarkdown, wordHtmlToBlocks } from "../src/editor/paste-table.js";

// The Word/Docs-like HTML from `report/editor-hunt-2026-11` finding 2 (hunt4 e4-paste.mjs).
const WORD = `<html xmlns:o="urn:schemas-microsoft-com:office:office"><body><p class=MsoTitle>Meeting notes<o:p></o:p></p><p class=MsoNormal><span style='font-family:Calibri;mso-bidi-font-weight:bold'><b>Agenda:</b> budget and dates<o:p></o:p></span></p><p class=MsoListParagraphCxSpFirst style='mso-list:l0 level1 lfo1'><![if !supportLists]><span>·<span style='font:7.0pt'>&nbsp;&nbsp;</span></span><![endif]>First point<o:p></o:p></p><p class=MsoListParagraphCxSpLast style='mso-list:l0 level1 lfo1'><![if !supportLists]><span>·<span>&nbsp;</span></span><![endif]>Second point<o:p></o:p></p><p class=MsoNormal><o:p>&nbsp;</o:p></p></body></html>`;
const WORD_NUMBERED = `<html xmlns:o="urn:schemas-microsoft-com:office:office"><body><p class=MsoTitle>Steps<o:p></o:p></p><p class=MsoListParagraphCxSpFirst style='mso-list:l0 level1 lfo1'><![if !supportLists]><span style='mso-list:Ignore'>1.<span style='font:7.0pt'>&nbsp;&nbsp;</span></span><![endif]>Wash<o:p></o:p></p><p class=MsoListParagraphCxSpLast style='mso-list:l0 level1 lfo1'><![if !supportLists]><span style='mso-list:Ignore'>2.<span style='font:7.0pt'>&nbsp;&nbsp;</span></span><![endif]>Dry<o:p></o:p></p></body></html>`;

describe("pasted Word HTML → headings and lists (#t5pdaztb)", () => {
  it("turns MsoTitle into a heading and mso-list bullets into a real list, with no literal bullet", () => {
    const out = pastedTablesToMarkdown(WORD);
    expect(out).toContain("<h1>Meeting notes</h1>");
    expect(out).toContain("<ul><li>First point</li><li>Second point</li></ul>");
    // Bold inside a normal Word paragraph stays.
    expect(out).toContain("<b>Agenda:</b>");
    expect(out).not.toContain("·");
  });

  it("turns a numbered mso-list into an ordered list", () => {
    const out = pastedTablesToMarkdown(WORD_NUMBERED);
    expect(out).toContain("<h1>Steps</h1>");
    expect(out).toContain("<ol><li>Wash</li><li>Dry</li></ol>");
    expect(out).not.toMatch(/1\.\s*Wash/);
  });

  it("leaves ordinary web HTML (a real <ul>) untouched", () => {
    const web = "<h2>Packing tips</h2><ul><li>Socks<ul><li>wool</li></ul></li><li>Hat</li></ul>";
    expect(pastedTablesToMarkdown(web)).toBe(web);
  });

  it("keeps content after a list in order (the list comes first)", () => {
    const html =
      `<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><span>·<span>&nbsp;</span></span>One</p>` +
      `<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><span>·<span>&nbsp;</span></span>Two</p>` +
      `<table><tr><td>X</td></tr></table>`;
    expect(wordHtmlToBlocks(html)).toBe(
      "<ul><li>One</li><li>Two</li></ul><table><tr><td>X</td></tr></table>",
    );
  });

  it("keeps Word's nested list levels", () => {
    const item = (level: number, text: string) =>
      `<p class=MsoListParagraph style='mso-list:l0 level${level} lfo1'><span>·<span>&nbsp;</span></span>${text}</p>`;
    expect(wordHtmlToBlocks(item(1, "Top") + item(2, "Nested") + item(1, "Back"))).toBe(
      "<ul><li>Top<ul><li>Nested</li></ul></li><li>Back</li></ul>",
    );
  });

  const bullet = (level: number, text: string) =>
    `<p class=MsoListParagraph style='mso-list:l0 level${level} lfo1'><span>·<span>&nbsp;</span></span>${text}</p>`;
  const numbered = (level: number, number: number, text: string) =>
    `<p class=MsoListParagraph style='mso-list:l0 level${level} lfo1'><span>${number}.<span>&nbsp;</span></span>${text}</p>`;

  it("starts a new list when the marker turns from bullets to numbers at the same level", () => {
    expect(wordHtmlToBlocks(bullet(1, "Apples") + bullet(1, "Pears") + numbered(1, 1, "Wash") + numbered(1, 2, "Dry"))).toBe(
      "<ul><li>Apples</li><li>Pears</li></ul><ol><li>Wash</li><li>Dry</li></ol>",
    );
  });

  it("keeps that switch inside the parent item when nested", () => {
    expect(wordHtmlToBlocks(bullet(1, "P") + bullet(2, "B") + numbered(2, 1, "N"))).toBe(
      "<ul><li>P<ul><li>B</li></ul><ol><li>N</li></ol></li></ul>",
    );
  });

  it("nests a list when a depth is skipped (1 → 3 → 2)", () => {
    expect(wordHtmlToBlocks(bullet(1, "P") + bullet(3, "Deep") + bullet(2, "Mid"))).toBe(
      "<ul><li>P<ul><li>Deep</li></ul><ul><li>Mid</li></ul></li></ul>",
    );
  });
});

describe("pasted HTML tables → GFM (#y5iqswjf)", () => {
  it("uses the first row as the header and pads short rows", () => {
    expect(rowsToMarkdown([["A", "B"], ["1", "2"], ["3"]])).toBe(
      "| A | B |\n|---|---|\n| 1 | 2 |\n| 3 |  |",
    );
  });
  it("handles a single row", () => {
    expect(rowsToMarkdown([["Only"]])).toBe("| Only |\n|---|");
  });
});

// The exact clipboard HTML from hunter-a's probe5.mjs GD1 (report/hunt-1-0-a, finding 2).
const GOOGLE_DOCS = `<meta charset="utf-8"><b id="docs-internal-guid-1" style="font-weight:normal">
<p dir="ltr"><span style="font-size:26pt;font-weight:400">Doc title</span></p>
<p dir="ltr"><span style="font-size:20pt;font-weight:400">Heading one</span></p>
<p dir="ltr"><span style="font-size:16pt;font-weight:400">Heading two</span></p>
<p dir="ltr"><span style="font-size:11pt;font-weight:400">A normal paragraph.</span></p>
<ul><li dir="ltr"><p><span style="font-size:11pt;font-weight:400">Bullet one</span></p></li><li dir="ltr"><p><span style="font-size:11pt;font-weight:400">Bullet two</span></p></li></ul>
</b>`;

describe("pasted Google Docs HTML → headings (report/hunt-1-0-a finding 2)", () => {
  it("turns Docs' Title, Heading 1 and Heading 2 into headings and keeps the body a paragraph", () => {
    const out = pastedTablesToMarkdown(GOOGLE_DOCS);
    expect(out).toContain("<h1>");
    expect(out).toContain("Doc title");
    expect(out).toContain("<h2>");
    expect(out).toContain("Heading one");
    expect(out).toContain("<h3>");
    expect(out).toContain("Heading two");
    expect(out).toMatch(/<p dir="ltr"><span style="font-size:11pt[^>]*>A normal paragraph\.<\/span><\/p>/);
  });

  it("keeps Docs' bullets and drops its space-only paragraph", () => {
    const html = `<b id="docs-internal-guid-2" style="font-weight:normal"><p><span style="font-size:26pt">Title</span></p><p><span style="font-size:11pt"> </span></p><p><span style="font-size:11pt">Body</span></p><ul><li><p><span style="font-size:11pt">One</span></p></li></ul></b>`;
    const out = pastedTablesToMarkdown(html);
    expect(out).toContain("<h1>");
    expect(out).toContain("<ul><li>");
    expect(out).toContain("One");
    expect(out).not.toMatch(/<p><span style="font-size:11pt"> <\/span><\/p>/);
  });

  it("leaves ordinary HTML with a 20pt span alone", () => {
    const web = '<p><span style="font-size:20pt">Not a Docs title</span></p>';
    expect(pastedTablesToMarkdown(web)).toBe(web);
  });
});

describe("pasted Google Docs HTML: body text is not a heading", () => {
  const docs = (body: string) => `<b id="docs-internal-guid-3" style="font-weight:normal">${body}</b>`;

  it("keeps a document written in 14pt body text as paragraphs", () => {
    const html = docs(
      '<p><span style="font-size:14pt">First line.</span></p>' +
        '<p><span style="font-size:14pt">Second line.</span></p>' +
        '<p><span style="font-size:14pt">Third line.</span></p>',
    );
    const out = pastedTablesToMarkdown(html);
    expect(out).not.toMatch(/<h[1-6]>/);
    expect(out.match(/<p>/g)).toHaveLength(3);
  });

  it("keeps a paragraph with one 20pt word a paragraph", () => {
    const html = docs(
      '<p><span style="font-size:20pt">big</span><span style="font-size:11pt"> word in a normal line.</span></p>',
    );
    const out = pastedTablesToMarkdown(html);
    expect(out).not.toMatch(/<h[1-6]>/);
    expect(out).toContain("word in a normal line");
  });

  it("leaves a paragraph inside a list item alone", () => {
    const html = docs(
      '<p><span style="font-size:11pt">Body.</span></p><ul><li><p><span style="font-size:14pt">Item</span></p></li></ul>',
    );
    const out = pastedTablesToMarkdown(html);
    expect(out).toContain("<li><p><span");
    expect(out).not.toContain("<li><h");
  });
});

describe("pasted Google Docs HTML: heading levels and body size", () => {
  const docs = (body: string) => `<b id="docs-internal-guid-4" style="font-weight:normal">${body}</b>`;
  const p = (pt: number, text: string) => `<p><span style="font-size:${pt}pt">${text}</span></p>`;

  it("without a Title, Docs Heading 1 is h1 and Heading 2 is h2", () => {
    const out = pastedTablesToMarkdown(docs(p(20, "Heading one") + p(16, "Heading two") + p(11, "Body one.") + p(11, "Body two.")));
    expect(out).toContain("<h1>");
    expect(out).toContain("Heading one");
    expect(out).toContain("<h2>");
    expect(out).toContain("Heading two");
    expect(out).not.toContain("<h3>");
  });

  it("keeps a single 20pt heading alone as h1, not body", () => {
    const out = pastedTablesToMarkdown(docs(p(20, "Only heading")));
    expect(out).toContain("<h1>");
    expect(out).toContain("Only heading");
  });

  it("keeps two H1s around a long paragraph as headings", () => {
    const paragraph = "A normal paragraph of body text that is longer than both of the headings around it put together.";
    const out = pastedTablesToMarkdown(docs(p(20, "First heading") + p(11, paragraph) + p(20, "Second heading")));
    expect(out.match(/<h1>/g)).toHaveLength(2);
    expect(out).toContain("First heading");
    expect(out).toContain("Second heading");
    expect(out).toContain(paragraph);
  });

  it("a 14pt body with a short caption and one heading stays body text", () => {
    const html = docs(
      p(14, "First line of body text, long enough to be the body of the document.") +
        p(14, "Second line of body text, also long and clearly body copy.") +
        p(14, "Third line of body text, still body copy.") +
        p(10, "Caption") +
        p(20, "Heading"),
    );
    const out = pastedTablesToMarkdown(html);
    expect(out.match(/<h1>/g)).toHaveLength(1);
    expect(out).toContain("Heading");
    expect(out).not.toContain("<h2>");
    expect(out.match(/<p><span style="font-size:14pt/g)).toHaveLength(3);
    expect(out).toContain("Caption");
  });

  it("with a Title, Title is h1 and Heading 1 is h2", () => {
    const out = pastedTablesToMarkdown(docs(p(26, "Doc title") + p(20, "Heading one")));
    expect(out).toContain("<h1>");
    expect(out).toContain("Doc title");
    expect(out).toContain("<h2>");
    expect(out).toContain("Heading one");
  });

  it("handles a 5,000-paragraph Docs paste in one pass", () => {
    const html = docs(p(11, "A line of body text in a long document.").repeat(5000));
    const started = performance.now();
    const out = pastedTablesToMarkdown(html);
    const elapsed = performance.now() - started;
    expect(out.match(/<p>/g)).toHaveLength(5000);
    expect(elapsed).toBeLessThan(300);
  });
});
