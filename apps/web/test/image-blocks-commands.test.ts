import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AllSelection, EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { ImageBlock } from "../src/editor/attachments/nodes.js";
import { appendVaultImagesToBlock, insertEmptyImageBlock, turnIntoImageBlock } from "../src/editor/image-blocks/commands.js";
import { Carousel, Gallery, compositionCancelRange, type CompositionRecord } from "../src/editor/image-blocks/nodes.js";
import { Column, Columns } from "../src/editor/columns/columns.js";
import { Callout, CalloutTitle } from "../src/editor/callout/callout.js";
import type { BlockRef } from "../src/lib/blocks.js";

const schema = getSchema([StarterKit, ImageBlock, Gallery, Carousel, Column, Columns, Callout, CalloutTitle]);
const image = (src: string) => schema.node("image", { src, obsidian: `![[${src}]]` });

function block(doc: EditorState["doc"], pos = 0): BlockRef {
  const node = doc.nodeAt(pos)!;
  return { from: pos, to: pos + node.nodeSize, node, depth: 1 };
}

describe("Turn into image blocks (format v1.5, D50)", () => {
  it("wraps a run of selected image blocks into a gallery, keeping the same image nodes", () => {
    const images = [image("a.png"), image("b.png"), image("c.png")];
    const doc = schema.node("doc", null, images);
    const state = EditorState.create({ schema, doc, selection: new AllSelection(doc) });
    const tr = turnIntoImageBlock(state, block(state.doc), "gallery")!;
    const gallery = tr.doc.firstChild!;
    expect(gallery.type.name).toBe("gallery");
    expect(gallery.childCount).toBe(3);
    for (let index = 0; index < 3; index += 1) {
      expect(gallery.child(index).attrs.obsidian).toBe(images[index]!.attrs.obsidian);
    }
    expect(tr.doc.childCount).toBe(1);
  });

  it("a gallery becomes a carousel and back without touching the images", () => {
    const asGallery = schema.node("doc", null, [schema.node("gallery", { label: "Trip" }, [image("a.png"), image("b.png")])]);
    const state = EditorState.create({ schema, doc: asGallery });
    const carousel = turnIntoImageBlock(state, block(state.doc), "carousel")!;
    expect(carousel.doc.firstChild!.type.name).toBe("carousel");
    expect(carousel.doc.firstChild!.childCount).toBe(2);
    expect(carousel.doc.firstChild!.attrs.label).toBe("Trip");
    expect(carousel.doc.firstChild!.attrs.source).toBeNull();

    const back = EditorState.create({ schema, doc: carousel.doc });
    const gallery = turnIntoImageBlock(back, block(back.doc), "gallery")!;
    expect(gallery.doc.firstChild!.type.name).toBe("gallery");
    expect(gallery.doc.firstChild!.childCount).toBe(2);
  });

  it("unwraps a gallery to its image blocks", () => {
    const doc = schema.node("doc", null, [schema.node("carousel", null, [image("a.png"), image("b.png"), image("c.png")])]);
    const state = EditorState.create({ schema, doc });
    const tr = turnIntoImageBlock(state, block(state.doc), "images")!;
    expect(tr.doc.childCount).toBe(3);
    expect([0, 1, 2].map((index) => tr.doc.child(index).type.name)).toEqual(["image", "image", "image"]);
  });
});


describe("cancelled IME composition (#eeq4p8nd)", () => {
  // A gallery last on the page, then the paragraph `compositionstart` created.
  function createdParagraphDoc(text: string) {
    const gallery = schema.node("gallery", null, [image("a.png")]);
    const paragraph = schema.node("paragraph", null, text ? schema.text(text) : undefined);
    const doc = schema.node("doc", null, [gallery, paragraph]);
    const after = gallery.nodeSize;
    const record: CompositionRecord = { blockPos: 0, caretStart: after + 1, createdParagraph: after };
    return { doc, record, after, contentStart: after + 1 };
  }

  it("deletes the created paragraph when it holds only the composition text", () => {
    const { doc, record, after, contentStart } = createdParagraphDoc("に");
    expect(compositionCancelRange(doc, contentStart + 1, record)).toEqual({
      from: after,
      to: after + doc.child(1).nodeSize,
      blockPos: 0,
    });
  });

  it("never deletes a created paragraph that holds user text", () => {
    const { doc, record, contentStart } = createdParagraphDoc("keep");
    // The caret is at the start: the paragraph holds more than composition text.
    expect(compositionCancelRange(doc, contentStart, record)).toBeNull();
  });

  it("cuts only the partial composition text in an existing textblock", () => {
    const gallery = schema.node("gallery", null, [image("a.png")]);
    const paragraph = schema.node("paragraph", null, schema.text("にほ"));
    const doc = schema.node("doc", null, [gallery, paragraph]);
    const contentStart = gallery.nodeSize + 1;
    const record: CompositionRecord = { blockPos: 0, caretStart: contentStart, createdParagraph: null };
    expect(compositionCancelRange(doc, contentStart + 2, record)).toEqual({ from: contentStart, to: contentStart + 2, blockPos: 0 });
  });

  it("leaves a stale record alone when the block is gone", () => {
    const record: CompositionRecord = { blockPos: 0, caretStart: 1, createdParagraph: null };
    const doc = schema.node("doc", null, [schema.node("paragraph", null, schema.text("on its own"))]);
    expect(compositionCancelRange(doc, 1, record)).toBeNull();
  });
});

describe("image blocks inside a column (#s9mjxvfz)", () => {
  function columnRow(secondContent: import("@tiptap/pm/model").Node[]) {
    const left = schema.node("column", null, [schema.node("paragraph", null, schema.text("Left stays."))]);
    const right = schema.node("column", null, secondContent);
    const row = schema.node("columns", null, [left, right]);
    return schema.node("doc", null, [row]);
  }
  const secondColumnStart = (doc: EditorState["doc"]) => 1 + doc.child(0).child(0).nodeSize;

  for (const kind of ["gallery", "carousel"] as const) {
    it(`replaces only the textblock in the second column (${kind})`, () => {
      const doc = columnRow([schema.node("paragraph", null, schema.text("Right"))]);
      const at = secondColumnStart(doc) + 1 + 1;
      const state = EditorState.create({ schema, doc });
      const tr = insertEmptyImageBlock(state, kind, at)!;
      expect(tr.doc.childCount).toBe(1);
      const row = tr.doc.child(0);
      expect(row.type.name).toBe("columns");
      expect(row.childCount).toBe(2);
      expect(row.child(0).textContent).toBe("Left stays.");
      expect(row.child(1).child(0).type.name).toBe(kind);
      expect(row.child(1).child(1).type.name).toBe("paragraph");
    });
  }

  it("Turn into wraps a run of images inside a column, leaving the row and other column", () => {
    const one = image("a.png");
    const two = image("b.png");
    const doc = columnRow([one, two]);
    const start = secondColumnStart(doc) + 1;
    const state = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, start, start + one.nodeSize + two.nodeSize),
    });
    const tr = turnIntoImageBlock(state, { from: start, to: start + one.nodeSize, node: one, depth: 2 }, "gallery")!;
    const row = tr.doc.child(0);
    expect(row.type.name).toBe("columns");
    expect(row.child(0).textContent).toBe("Left stays.");
    expect(row.child(1).child(0).type.name).toBe("gallery");
    expect(row.child(1).child(0).childCount).toBe(2);
  });
});


describe("insertEmptyImageBlock never deletes text or a container (#s9mjxvfz)", () => {
  const paragraphs = (doc: EditorState["doc"]) => {
    const positions: number[] = [];
    doc.descendants((node, pos) => {
      if (node.type.name === "paragraph") positions.push(pos);
    });
    return positions;
  };

  it("splits a paragraph at the caret, keeping the text on both sides", () => {
    const doc = schema.node("doc", null, [schema.node("paragraph", null, schema.text("Hello world"))]);
    const state = EditorState.create({ schema, doc });
    const at = 1 + 5;
    const tr = insertEmptyImageBlock(state, "gallery", at)!;
    expect(tr.doc.childCount).toBe(3);
    expect(tr.doc.child(0).textContent).toBe("Hello");
    expect(tr.doc.child(1).type.name).toBe("gallery");
    expect(tr.doc.child(2).textContent).toBe(" world");
  });

  it("keeps the other items of a list byte-identical", () => {
    const item = (text: string) => schema.node("listItem", null, [schema.node("paragraph", null, schema.text(text))]);
    const doc = schema.node("doc", null, [schema.node("bulletList", null, [item("one"), item("two")])]);
    const state = EditorState.create({ schema, doc });
    const at = paragraphs(doc)[1]! + 1;
    const tr = insertEmptyImageBlock(state, "carousel", at)!;
    const list = tr.doc.child(0);
    expect(list.type.name).toBe("bulletList");
    expect(list.childCount).toBe(2);
    expect(list.child(0).textContent).toBe("one");
    expect(list.child(1).textContent).toBe("two");
    // The block goes after the whole list, where it reads back as a block.
    expect(tr.doc.child(1).type.name).toBe("carousel");
  });

  it("keeps a blockquote around the block", () => {
    const doc = schema.node("doc", null, [
      schema.node("blockquote", null, [schema.node("paragraph", null, schema.text("Inside"))]),
    ]);
    const state = EditorState.create({ schema, doc });
    const at = paragraphs(doc)[0]! + 1 + "Inside".length;
    const tr = insertEmptyImageBlock(state, "gallery", at)!;
    const quote = tr.doc.child(0);
    expect(quote.type.name).toBe("blockquote");
    expect(quote.childCount).toBe(1);
    expect(quote.child(0).textContent).toBe("Inside");
    expect(tr.doc.child(1).type.name).toBe("gallery");
  });

  it("keeps a callout around the block", () => {
    const doc = schema.node("doc", null, [
      schema.node("callout", { type: "note" }, [
        schema.node("calloutTitle", null, schema.text("Title")),
        schema.node("paragraph", null, schema.text("Body")),
      ]),
    ]);
    const state = EditorState.create({ schema, doc });
    const at = paragraphs(doc)[0]! + 1 + "Body".length;
    const tr = insertEmptyImageBlock(state, "gallery", at)!;
    const callout = tr.doc.child(0);
    expect(callout.type.name).toBe("callout");
    expect(callout.childCount).toBe(2);
    expect(callout.child(0).textContent).toBe("Title");
    expect(callout.child(1).textContent).toBe("Body");
    expect(tr.doc.child(1).type.name).toBe("gallery");
  });
});

describe("append vault images by reference (#earjyuex)", () => {
  it("adds the picked images in one transaction, without copying or uploading", () => {
    const gallery = schema.node("gallery", null, [image("a.png")]);
    const doc = schema.node("doc", null, [gallery]);
    const state = EditorState.create({ schema, doc });
    const tr = appendVaultImagesToBlock(state, block(state.doc), [
      { path: "attachments/one.png", name: "one.png", modified: "2026-12-01T00:00:00Z" },
      { path: "attachments/two.png", name: "two.png", modified: "2026-12-01T00:00:00Z" },
    ])!;
    const after = tr.doc.firstChild!;
    expect(after.type.name).toBe("gallery");
    expect(after.childCount).toBe(3);
    expect(after.child(1).attrs.src).toBe("attachments/one.png");
    expect(after.child(1).attrs.alt).toBe("one");
    expect(after.child(2).attrs.src).toBe("attachments/two.png");
    expect(after.child(2).attrs.alt).toBe("two");
    // The untouched original line keeps its bytes; the added ones are Markdown links.
    expect(after.child(0).attrs.obsidian).toBe(image("a.png").attrs.obsidian);
  });
});
