import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Schema, type Node as PMNode } from "@tiptap/pm/model";
import { createRequire } from "node:module";
import MarkdownIt from "markdown-it";
import { MarkdownParser, MarkdownSerializer, defaultMarkdownSerializer } from "prosemirror-markdown";
import { describe, expect, it } from "vitest";
import { escapeMarkdownText } from "../src/editor/raw-markdown/text.js";
import { Spoiler, spoilerMarkdownPlugin } from "../src/editor/spoiler.js";
import { GumplyTable, GumplyTableCell, GumplyTableHeader, GumplyTableRow, serializeTable } from "../src/editor/table/table.js";

const md = new MarkdownIt({ html: false });
spoilerMarkdownPlugin(md);

describe("||spoiler|| in Markdown (format v1.5)", () => {
  it("reads an exact-form pair as a spoiler mark", () => {
    const tokens = md.parse("Some ||hidden|| text.", {});
    const inline = tokens.find((token) => token.type === "inline")!;
    expect(inline.children!.map((child) => child.type)).toEqual(["text", "mark_open", "text", "mark_close", "text"]);
    expect(inline.children![1]!.markup).toBe("||");
  });

  it("leaves prose, spacing and unclosed pairs alone", () => {
    for (const source of ["a || b", "a ||b", "a|| b", "|| spaced ||", "||unclosed", "a | b | c"]) {
      const inline = md.parse(source, {}).find((token) => token.type === "inline")!;
      expect(inline.children!.some((child) => child.type === "mark_open"), source).toBe(false);
    }
  });

  it("does not capture code spans or an escaped literal", () => {
    for (const source of ["`||code||`", "\\||literal||"]) {
      const inline = md.parse(source, {}).find((token) => token.type === "inline")!;
      expect(inline.children!.some((child) => child.type === "mark_open"), source).toBe(false);
    }
  });

  it("does not span a soft break, and does not nest in v1", () => {
    const broken = md.parse("||one\ntwo||", {}).find((token) => token.type === "inline")!;
    expect(broken.children!.some((child) => child.type === "mark_open")).toBe(false);
    // The inner pair wins; the outer pipes stay text.
    const nested = md.parse("||a ||b|| c||", {}).find((token) => token.type === "inline")!;
    expect(nested.children!.filter((child) => child.type === "mark_open")).toHaveLength(1);
  });

  // Same round trip as highlight.test.ts: the editor's mark storage spec.
  const schema = new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: { content: "text*", toDOM: () => ["p", 0] },
      text: {},
    },
    marks: {
      strong: { toDOM: () => ["strong", 0] },
      em: { toDOM: () => ["em", 0] },
      code: { toDOM: () => ["code", 0] },
      spoiler: { toDOM: () => ["span", { class: "md-spoiler" }, 0] },
    },
  });
  const parser = new MarkdownParser(schema, md, {
    paragraph: { block: "paragraph" },
    strong: { mark: "strong" },
    em: { mark: "em" },
    code_inline: { mark: "code" },
    mark: { mark: "spoiler" },
  });
  const serializer = new MarkdownSerializer(
    { paragraph: defaultMarkdownSerializer.nodes.paragraph!, text: defaultMarkdownSerializer.nodes.text! },
    {
      strong: defaultMarkdownSerializer.marks.strong!,
      em: defaultMarkdownSerializer.marks.em!,
      code: defaultMarkdownSerializer.marks.code!,
      spoiler: { open: "||", close: "||", mixable: true, expelEnclosingWhitespace: true },
    },
  );
  const roundTrip = (source: string) => serializer.serialize(parser.parse(source) as PMNode);

  it("round-trips byte for byte, including a mark inside the spoiler", () => {
    for (const source of [
      "Some ||hidden|| text.",
      "||start|| and end ||here||",
      "||a **bold** c|| and ||half *italic*||.",
    ]) {
      expect(roundTrip(source)).toBe(source);
    }
  });

  it("writes a new spoiler as ||text||, spaces outside the markers", () => {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("Plan "), schema.text(" key part ", [schema.marks.spoiler!.create()]), schema.text("done")]),
    ]);
    expect(serializer.serialize(doc)).toBe("Plan  ||key part|| done");
  });
});

describe("the pipe-aware text rule keeps every other terminator (markdown-it drift guard)", () => {
  // The editor parses with tiptap-markdown's nested markdown-it (14.3.3), not the root one (15.x);
  // the guard must hold on the instance spoiler.ts actually patches.
  const require = createRequire(import.meta.url);
  const editorMarkdownItPath = `${process.cwd()}/node_modules/tiptap-markdown/node_modules/markdown-it`;
  const EditorMarkdownIt = require(editorMarkdownItPath) as new (options?: Record<string, unknown>) => any;
  const tokens = (instance: any, source: string) => {
    const inline = instance.parseInline(source, {})[0]!;
    return JSON.stringify(
      (inline.children ?? []).map((child: { type: string; content: string; markup: string }) => ({
        type: child.type,
        content: child.content,
        markup: child.markup,
      })),
    );
  };
  it("parses every ASCII punctuation character the same on the editor and root instances", () => {
    const instances: Array<[string, any]> = [
      ["editor 14.3.3", EditorMarkdownIt],
      ["root 15.x (preview/export)", MarkdownIt],
    ];
    for (const [name, Ctor] of instances) {
      const plain = new Ctor({ html: false });
      const withSpoiler = new Ctor({ html: false });
      spoilerMarkdownPlugin(withSpoiler);
      for (let code = 0x21; code <= 0x7e; code += 1) {
        const char = String.fromCharCode(code);
        if (!/[!-\/:-@[-`{-~]/.test(char)) continue;
        const source = `a${char}b`;
        // A lone `|` is not a spoiler delimiter and must tokenise exactly as before; a `||` run is
        // the one intentional difference (covered by the tests above).
        expect(tokens(withSpoiler, source), `${name} ${char}`).toBe(tokens(plain, source));
      }
    }
  });
});

describe("the editor's markdown → HTML path keeps the mark", () => {
  const require = createRequire(import.meta.url);
  const EditorMarkdownIt = require(`${process.cwd()}/node_modules/tiptap-markdown/node_modules/markdown-it`) as new (
    options?: Record<string, unknown>,
  ) => any;

  it("renders span.md-spoiler, which is what parseHTML matches", () => {
    const editorMd = new EditorMarkdownIt({ html: false });
    spoilerMarkdownPlugin(editorMd);
    expect(editorMd.render("a ||b|| c")).toContain('<span class="md-spoiler">b</span>');
  });
});

describe("a literal ||x|| in plain text stays literal", () => {
  it("escapes the opening pipe so a save cannot turn it into a spoiler", () => {
    expect(escapeMarkdownText("show ||x|| as typed", false)).toBe("show \\||x|| as typed");
    expect(escapeMarkdownText("a || b", false)).toBe("a || b");
    expect(escapeMarkdownText("a | b | c", false)).toBe("a | b | c");
    const inline = md.parse(escapeMarkdownText("show ||x|| as typed", false), {}).find((token) => token.type === "inline")!;
    expect(inline.children!.some((child) => child.type === "mark_open")).toBe(false);
  });
});

describe("a spoiler in a GFM table cell (D40 convention)", () => {
  const schema = getSchema([StarterKit, Spoiler, GumplyTable, GumplyTableRow, GumplyTableHeader, GumplyTableCell]);
  const d = defaultMarkdownSerializer.nodes;
  const m = defaultMarkdownSerializer.marks;
  const serializer = new MarkdownSerializer(
    { doc: d.doc!, text: d.text!, paragraph: d.paragraph!, table: serializeTable as never },
    { bold: m.strong!, italic: m.em!, spoiler: { open: "||", close: "||", mixable: true, expelEnclosingWhitespace: true } },
  );
  const para = (content: PMNode[]) => schema.node("paragraph", null, content);
  const cell = (content: PMNode[]) => schema.node("tableCell", { align: null }, [para(content)]);
  const row = (...cells: PMNode[]) => schema.node("tableRow", null, cells);

  it("writes \\|\\|…\\|\\| and reads both spellings back", () => {
    const hidden = schema.text("hidden", [schema.marks.spoiler!.create()]);
    const doc = schema.node("doc", null, [
      schema.node("table", null, [
        row(schema.node("tableHeader", { align: null }, [para([schema.text("A")])]), schema.node("tableHeader", { align: null }, [para([schema.text("B")])])),
        row(cell([hidden]), cell([schema.text("x")])),
      ]),
    ]);
    const out = serializer.serialize(doc);
    expect(out).toContain("\\|\\|hidden\\|\\|");
    // Both the escaped cell form and the bare form parse as the same spoiler.
    for (const source of ["| A |\n|---|\n| \\|\\|hidden\\|\\| |", "||hidden||"]) {
      const inline = md
        .parse(source, {})
        .find((token) => token.type === "inline" && String(token.content).includes("hidden"))!;
      expect(inline.children!.some((child) => child.type === "mark_open"), source).toBe(true);
    }
  });
});
