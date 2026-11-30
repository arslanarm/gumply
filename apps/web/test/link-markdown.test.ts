import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { MarkdownSerializer, defaultMarkdownSerializer } from "prosemirror-markdown";
import type { Mark } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import { MarkdownLink, markdownLink } from "../src/editor/link.js";
import { colorSerializer, TextColor } from "../src/editor/color.js";
import { Highlight } from "../src/editor/highlight.js";

const schema = getSchema([StarterKit, MarkdownLink, TextColor, Highlight]);
const d = defaultMarkdownSerializer.nodes;
const serializer = new MarkdownSerializer(
  { doc: d.doc!, text: d.text!, paragraph: d.paragraph! },
  {
    ...defaultMarkdownSerializer.marks,
    link: markdownLink as never,
    bold: defaultMarkdownSerializer.marks.strong!,
    italic: defaultMarkdownSerializer.marks.em!,
    strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
    textColor: { ...colorSerializer, mixable: false, expelEnclosingWhitespace: false } as never,
    highlight: { open: "==", close: "==", mixable: true, expelEnclosingWhitespace: true },
  },
);

const link = (href: string, title: string | null = null) => schema.marks.link!.create({ href, title });
const para = (...nodes: ReturnType<typeof schema.text>[]) =>
  schema.node("doc", null, [schema.node("paragraph", null, nodes)]);

describe("Markdown links (#jmg9g5t3 hunt)", () => {
  it("keeps the URL of a [text](url) link", () => {
    const doc = para(schema.text("see "), schema.text("docs", [link("https://example.com/docs")]), schema.text(" now"));
    expect(serializer.serialize(doc)).toBe("see [docs](https://example.com/docs) now");
  });

  it("writes a linkified URL back as the bare URL, unescaped", () => {
    const url = "https://example.com/a_b*c";
    expect(serializer.serialize(para(schema.text("visit "), schema.text(url, [link(url)]), schema.text(" today"))))
      .toBe(`visit ${url} today`);
    expect(serializer.serialize(para(schema.text("www.example.com", [link("http://www.example.com")]))))
      .toBe("www.example.com");
  });

  it("keeps a link whose text is a URL but points elsewhere", () => {
    const doc = para(schema.text("https://a.com", [link("https://b.com")]));
    expect(serializer.serialize(doc)).toBe("[https://a.com](https://b.com)");
  });

  // #dssv5666: a colour or highlight inside a bare URL used to swallow the link (the span was
  // written without brackets, or an angle autolink came out as `<<span>…</span>>`). The link falls
  // back to `[text](href)` so the mark and the link both survive.
  it("keeps a coloured angle autolink a link", () => {
    const url = "https://example.com";
    const colour = schema.marks.textColor!.create({ color: "var(--color-cyan)" });
    const angle = schema.marks.link!.create({ href: url, autolink: "angle" });
    expect(serializer.serialize(para(schema.text(url, [angle, colour])))).toBe(
      `[<span style="color: var(--color-cyan);">${url}</span>](${url})`,
    );
  });

  // #dssv5666 (@lead, (a)): `**<https://x.com>**` cannot keep its bytes: Link ranks after bold/
  // italic/strike/highlight in ProseMirror's order, so those are inner marks and only `[…](…)` can
  // hold them. This pins the accepted rewrite (valid, and the marks survive the reload).
  it("writes an angle autolink inside a source-outer mark as [marked](href)", () => {
    const url = "https://x.com";
    const angle = schema.marks.link!.create({ href: url, autolink: "angle" });
    const write = (mark: Mark) => serializer.serialize(para(schema.text(url, [mark, angle])));
    expect(write(schema.marks.bold!.create())).toBe(`[**${url}**](${url})`);
    expect(write(schema.marks.italic!.create())).toBe(`[*${url}*](${url})`);
    expect(write(schema.marks.strike!.create())).toBe(`[~~${url}~~](${url})`);
    expect(write(schema.marks.highlight!.create())).toBe(`[==${url}==](${url})`);
  });

  it("keeps link titles", () => {
    const doc = para(schema.text("x", [link("https://x.com", "Tip")]));
    expect(serializer.serialize(doc)).toBe('[x](https://x.com "Tip")');
  });
});
