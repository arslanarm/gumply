import { Fragment, Schema, Slice } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import { keptBlockSource, protectSliceEscapes, registerBlockSources, restoreSliceEscapes, stripBlockSourceMarkers, withoutBlockSourceMarkers } from "../src/editor/raw-markdown/block-source.js";
import { normalizeEditorMarkdown } from "../src/lib/markdown.js";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      attrs: { blockSourceId: { default: null } },
      toDOM: () => ["p", 0],
    },
    heading: {
      group: "block",
      content: "inline*",
      attrs: { level: { default: 1 }, blockSourceId: { default: null } },
      toDOM: () => ["h1", 0],
    },
    blockquote: { group: "block", content: "block+", toDOM: () => ["blockquote", 0] },
    bulletList: { group: "block", content: "(listItem | taskItem)+", toDOM: () => ["ul", 0] },
    listItem: {
      content: "block+",
      attrs: { blockSourceId: { default: null } },
      toDOM: () => ["li", 0],
    },
    taskItem: {
      content: "block+",
      attrs: { blockSourceId: { default: null } },
      toDOM: () => ["li", 0],
    },
    text: { group: "inline" },
    wikiLink: { inline: true, group: "inline", atom: true, attrs: { target: { default: "" } }, toDOM: () => ["wiki-link"] },
  },
  marks: {
    link: { attrs: { href: {}, markdownSource: { default: null } }, toDOM: () => ["a", 0] },
  },
});

const paragraph = (text: string, id: number | null = null) =>
  schema.node("paragraph", { blockSourceId: id === null ? null : `1:${id}` }, text ? [schema.text(text)] : []);
const heading = (text: string, id: number | null = null) =>
  schema.node("heading", { level: 2, blockSourceId: id === null ? null : `1:${id}` }, [schema.text(text)]);
const doc = (...nodes: ReturnType<typeof paragraph>[]) => schema.node("doc", null, nodes);

describe("untouched blocks keep their source (#2e82b7a7)", () => {
  it("remembers a block by its node object", () => {
    const first = paragraph("**<https://x.com>**", 0);
    const second = paragraph("plain", 2);
    registerBlockSources(doc(first, heading("Head", 1), second), [
      { kind: "paragraph", source: "**<https://x.com>**", text: "**<https://x.com>**", generation: 1 },
      { kind: "heading", source: "## Head", text: "Head", generation: 1 },
      { kind: "paragraph", source: "plain", text: "plain", generation: 1 },
    ]);
    expect(keptBlockSource(first)).toBe("**<https://x.com>**");
    expect(keptBlockSource(second)).toBe("plain");
  });

  it("an edited block is a new node and is re-serialized; untouched siblings still keep theirs", () => {
    const first = paragraph("**<https://x.com>**", 0);
    const second = paragraph("plain", 1);
    registerBlockSources(doc(first, second), [
      { kind: "paragraph", source: "**<https://x.com>**", text: "**<https://x.com>**", generation: 1 },
      { kind: "paragraph", source: "plain", text: "plain", generation: 1 },
    ]);
    const edited = paragraph("edited", 1);
    expect(keptBlockSource(edited)).toBeNull();
    expect(keptBlockSource(first)).toBe("**<https://x.com>**");
  });

  it("a slice no node claims is fine (that block vanished)", () => {
    const only = paragraph("x", 0);
    registerBlockSources(doc(only), [
      { kind: "paragraph", source: "x", text: "x", generation: 1 },
      { kind: "paragraph", source: "vanished", text: "vanished", generation: 1 },
    ]);
    expect(keptBlockSource(only)).toBe("x");
  });

  // The review's off-by-one: one early paragraph became two nodes and a later one vanished, so the
  // count and kinds still match. Two nodes claim slice 0 here; nothing may be registered.
  it("registers nothing when two nodes claim one slice", () => {
    const first = paragraph("a", 0);
    const twin = paragraph("b", 0);
    registerBlockSources(doc(first, twin, heading("c", 1)), [
      { kind: "paragraph", source: "a", text: "a", generation: 1 },
      { kind: "heading", source: "## c", text: "c", generation: 1 },
      { kind: "paragraph", source: "gone", text: "gone", generation: 1 },
    ]);
    expect(keptBlockSource(first)).toBeNull();
    expect(keptBlockSource(twin)).toBeNull();
  });

  it("an unknown index is structural: nothing on the page is registered", () => {
    const first = paragraph("a", 0);
    const second = paragraph("b", 9);
    registerBlockSources(doc(first, second), [{ kind: "paragraph", source: "a", text: "a", generation: 1 }]);
    expect(keptBlockSource(first)).toBeNull();
  });

  it("a kind mismatch skips only that block; the others keep their slices (#hk7x32zt)", () => {
    const good = paragraph("a", 0);
    const wrongKind = paragraph("b", 1);
    registerBlockSources(doc(good, wrongKind), [
      { kind: "paragraph", source: "a", text: "a", generation: 1 },
      { kind: "heading", source: "## b", text: "b", generation: 1 },
    ]);
    expect(keptBlockSource(good)).toBe("a");
    expect(keptBlockSource(wrongKind)).toBeNull();
  });

  it("a text mismatch left after whitespace is set aside is structural: nothing registers (#hk7x32zt)", () => {
    const good = paragraph("kept", 0);
    const other = paragraph("other words", 1);
    registerBlockSources(doc(good, other), [
      { kind: "paragraph", source: "_kept_", text: "kept", generation: 1 },
      { kind: "paragraph", source: "some words", text: "some words", generation: 1 },
    ]);
    // Safety wins over hit rate: an unexplained mismatch means no slice is trusted for the page.
    expect(keptBlockSource(good)).toBeNull();
    expect(keptBlockSource(other)).toBeNull();
  });

  it("matches across a double space and a tab (the HTML collapse / tab atom)", () => {
    const doubled = paragraph("Sentence one. Sentence two", 0);
    const tabbed = paragraph("Word after a tab", 1);
    registerBlockSources(doc(doubled, tabbed), [
      { kind: "paragraph", source: "Sentence one.  Sentence two", text: "Sentence one.  Sentence two", generation: 1 },
      { kind: "paragraph", source: "Word	after a tab", text: "Word\tafter a tab", generation: 1 },
    ]);
    expect(keptBlockSource(doubled)).toBe("Sentence one.  Sentence two");
    expect(keptBlockSource(tabbed)).toBe("Word\tafter a tab");
  });

  it("keeps a slice whose source has trailing spaces (the editor's text drops them)", () => {
    // `serializeNote` trims the *file's* end, but registration must not drop this block's slice.
    const last = paragraph("Last paragraph", 0);
    registerBlockSources(doc(last), [
      { kind: "paragraph", source: "Last paragraph   ", text: "Last paragraph   ", generation: 1 },
    ]);
    expect(keptBlockSource(last)).toBe("Last paragraph   ");
  });

  it("pairs a block with an atom: its text is empty in the source and on the node", () => {
    const link = schema.nodes.wikiLink!.create({ target: "Page" });
    const node = schema.node("paragraph", { blockSourceId: "1:0" }, [schema.text("see "), link, schema.text(" now")]);
    // `[[Page]]` contributes no text on either side.
    registerBlockSources(schema.node("doc", null, [node]), [{ kind: "paragraph", source: "see [[Page]] now", text: "see  now", generation: 1 }]);
    expect(keptBlockSource(node)).toBe("see [[Page]] now");
  });

  it("never leaks the NUL sentinels into saved output", () => {
    const source = protectSliceEscapes("Not a link: \\[\\[Page\\]\\] stays.");
    const saved = restoreSliceEscapes(normalizeEditorMarkdown(source));
    expect(saved).toBe("Not a link: \\[\\[Page\\]\\] stays.");
    expect(saved).not.toContain("\u0000");
  });

  it("registers nothing for a marker from another parse (stale module array)", () => {
    const node = schema.node("paragraph", { blockSourceId: "2:0" }, [schema.text("a")]);
    registerBlockSources(schema.node("doc", null, [node]), [
      { kind: "paragraph", source: "a", text: "a", generation: 1 },
    ]);
    expect(keptBlockSource(node)).toBeNull();
  });

  it("strips the marker from a pasted slice, so it equals an unmarked paragraph", () => {
    const stripped = stripBlockSourceMarkers(new Slice(Fragment.from(paragraph("pasted", 0)), 0, 0));
    expect(stripped.content.firstChild!.eq(paragraph("pasted"))).toBe(true);
  });

  it("gives an empty paragraph (&nbsp; empty line) no slice", () => {
    const empty = schema.node("paragraph", { blockSourceId: "1:0" }, []);
    registerBlockSources(schema.node("doc", null, [empty]), [
      { kind: "paragraph", source: "&nbsp;", text: "", generation: 1 },
    ]);
    expect(keptBlockSource(empty)).toBeNull();
  });

  it("leaves a reference-style link's paragraph to its own source logic", () => {
    const source = JSON.stringify({ href: "https://x.com", title: null, label: "x", tail: "[r1]" });
    const link = schema.marks.link!.create({ href: "https://x.com", markdownSource: source });
    const reference = schema.node("paragraph", { blockSourceId: "1:0" }, [schema.text("x", [link])]);
    registerBlockSources(schema.node("doc", null, [reference]), [{ kind: "paragraph", source: "[x][r1]", text: "x", generation: 1 }]);
    expect(keptBlockSource(reference)).toBeNull();
  });
});

describe("nested blocks keep their source (#5m3rijrf)", () => {
  const quote = (...nodes: ReturnType<typeof paragraph>[]) => schema.node("blockquote", null, nodes);
  const listItem = (child: ReturnType<typeof paragraph>, id: string | null = null, task = false) =>
    schema.node(task ? "taskItem" : "listItem", { blockSourceId: id }, [child]);
  const list = (...items: ReturnType<typeof listItem>[]) => schema.node("bulletList", null, items);

  it("registers a paragraph inside a blockquote by its own marker", () => {
    const inner = paragraph("__bold__", 1);
    const before = paragraph("before", 0);
    registerBlockSources(doc(before, quote(inner)), [
      { kind: "paragraph", source: "before", text: "before", generation: 1 },
      { kind: "paragraph", source: "__bold__", text: "__bold__", generation: 1 },
    ]);
    expect(keptBlockSource(inner)).toBe("__bold__");
    expect(keptBlockSource(before)).toBe("before");
  });

  it("pairs a tight item's <li> marker with its first child paragraph", () => {
    const item = listItem(paragraph("_x_", null), "1:1");
    registerBlockSources(doc(paragraph("a", 0), list(item)), [
      { kind: "paragraph", source: "a", text: "a", generation: 1 },
      { kind: "paragraph", source: "_x_", text: "_x_", generation: 1 },
    ]);
    expect(keptBlockSource(item.firstChild!)).toBe("_x_");
  });

  it("pairs a to-do item's marker (its text has no checkbox)", () => {
    const item = listItem(paragraph("todo", null), "1:0", true);
    registerBlockSources(doc(list(item)), [{ kind: "paragraph", source: "todo", text: "todo", generation: 1 }]);
    expect(keptBlockSource(item.firstChild!)).toBe("todo");
  });

  it("registers nothing when an <li> marker's first child is not a paragraph", () => {
    const item = schema.node("listItem", { blockSourceId: "1:0" }, [heading("h", null)]);
    const other = paragraph("a", 1);
    registerBlockSources(doc(other, list(item as never)), [
      { kind: "paragraph", source: "a", text: "a", generation: 1 },
      { kind: "paragraph", source: "h", text: "h", generation: 1 },
    ]);
    expect(keptBlockSource(other)).toBeNull();
  });

  it("registers nothing when a top-level and a nested block claim one slice", () => {
    const outer = paragraph("a", 0);
    const inner = paragraph("a", 0);
    registerBlockSources(doc(outer, quote(inner)), [{ kind: "paragraph", source: "a", text: "a", generation: 1 }]);
    expect(keptBlockSource(outer)).toBeNull();
    expect(keptBlockSource(inner)).toBeNull();
  });

  it("skips an empty first paragraph but keeps the other pairs", () => {
    const empty = schema.node("paragraph", { blockSourceId: null }, []);
    const item = listItem(empty as ReturnType<typeof paragraph>, "1:0");
    const sibling = paragraph("kept", 1);
    registerBlockSources(doc(list(item), sibling), [
      { kind: "paragraph", source: "", text: "", generation: 1 },
      { kind: "paragraph", source: "kept", text: "kept", generation: 1 },
    ]);
    expect(keptBlockSource(sibling)).toBe("kept");
  });
});

describe("the source marker is bookkeeping, not content (#5m3rijrf)", () => {
  it("clears it at every depth, so a fresh parse equals the editor's nodes", () => {
    const inner = paragraph("a", 0);
    const item = schema.node("listItem", { blockSourceId: "1:0" }, [inner]);
    const list = schema.node("bulletList", null, [item]);
    const withMarkers = schema.node("doc", null, [list]);
    const first = withoutBlockSourceMarkers(withMarkers);
    const second = withoutBlockSourceMarkers(schema.node("doc", null, [schema.node("bulletList", null, [schema.node("listItem", { blockSourceId: "2:0" }, [paragraph("a", null)])])]));
    expect(first.eq(second)).toBe(true);
  });
});
