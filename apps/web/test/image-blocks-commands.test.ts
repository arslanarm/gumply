import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AllSelection, EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { ImageBlock } from "../src/editor/attachments/nodes.js";
import { turnIntoImageBlock } from "../src/editor/image-blocks/commands.js";
import { Carousel, Gallery } from "../src/editor/image-blocks/nodes.js";
import type { BlockRef } from "../src/lib/blocks.js";

const schema = getSchema([StarterKit, ImageBlock, Gallery, Carousel]);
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
