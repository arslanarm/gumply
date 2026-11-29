import { describe, expect, it } from "vitest";
import { pastedTablesToMarkdown, rowsToMarkdown } from "../src/editor/paste-table.js";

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
