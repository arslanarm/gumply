import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AllSelection, EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { ImageBlock } from "../src/editor/attachments/nodes.js";
import { insertEmptyImageBlock, turnIntoImageBlock } from "../src/editor/image-blocks/commands.js";
import { Carousel, Gallery } from "../src/editor/image-blocks/nodes.js";
import { Column, Columns } from "../src/editor/columns/columns.js";
import type { BlockRef } from "../src/lib/blocks.js";

const schema = getSchema([StarterKit, ImageBlock, Gallery, Carousel, Column, Columns]);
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
