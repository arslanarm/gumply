import { getSchema } from "@tiptap/core";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import MarkdownIt from "markdown-it";
import { MarkdownSerializer, defaultMarkdownSerializer } from "prosemirror-markdown";
import { describe, expect, it } from "vitest";
import { Callout, CalloutTitle } from "../src/editor/callout/callout.js";
import { ImageBlock } from "../src/editor/attachments/nodes.js";
import { Gallery, Carousel } from "../src/editor/image-blocks/nodes.js";
import { isImageLine, serializeImageBlock } from "../src/editor/image-blocks/markdown.js";
import { rawMarkdownPlugin } from "../src/editor/raw-markdown/markdown-plugin.js";
import { wikilinkMarkdownPlugin } from "../src/editor/wikilink/markdown-plugin.js";

const md = new MarkdownIt({ html: false });
wikilinkMarkdownPlugin(md);
rawMarkdownPlugin(md);

const decode = (value: string) =>
  value.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

interface Block {
  kind: string;
  label: string | null;
  source: string | null;
  images: number;
}

/** Every image block in the rendered HTML, outermost first. */
function blocks(markdown: string): Block[] {
  const html = md.render(markdown);
  const starts = [...html.matchAll(/<div data-gumply-image-block="([^"]*)"(?: data-image-block-label="([^"]*)")? data-md-image-block-source="([^"]*)">/g)];
  return starts.map((match, index) => {
    const from = match.index! + match[0].length;
    const to = index + 1 < starts.length ? starts[index + 1]!.index! : html.length;
    const chunk = html.slice(from, to);
    return {
      kind: match[1]!,
      label: match[2] === undefined ? null : decode(match[2]),
      source: match[3] === undefined ? null : decode(match[3]),
      images: (chunk.match(/<img /g) ?? []).length,
    };
  });
}

function calloutDivs(markdown: string): string[] {
  return [...md.render(markdown).matchAll(/<div data-gumply-callout="([^"]*)"/g)].map((match) => match[1]!);
}

const GALLERY = "> [!gallery] Weekend photos\n> ![[harbour.png]]\n> ![[meadow.png|300]]";
const CAROUSEL = "> [!carousel]\n> ![[harbour.png]]\n> ![A quiet evening|400](attachments/evening.png)";

describe("image blocks: the exact callout form only (format v1.5, D50)", () => {
  it("reads a gallery and a carousel at the top level, keeping their source", () => {
    expect(blocks(GALLERY)).toEqual([{ kind: "gallery", label: "Weekend photos", source: GALLERY, images: 2 }]);
    expect(blocks(CAROUSEL)).toEqual([{ kind: "carousel", label: null, source: CAROUSEL, images: 2 }]);
  });

  it("an empty gallery re-reads as an empty block (the slash insert)", () => {
    expect(blocks("> [!gallery]")).toEqual([{ kind: "gallery", label: null, source: "> [!gallery]", images: 0 }]);
  });

  it("allows blank quote lines between images; they don't become slides", () => {
    const source = "> [!gallery]\n> ![[a.png]]\n>\n> ![[b.png]]";
    expect(blocks(source)).toEqual([{ kind: "gallery", label: null, source, images: 2 }]);
  });

  it("near misses stay normal callouts, byte-exact", () => {
    for (const source of [
      "> [!Gallery]\n> ![[a.png]]",
      "> [!gallery]-\n> ![[a.png]]",
      "> [!gallery]+\n> ![[a.png]]",
      "> [!gallery]\n> a paragraph",
      "> [!gallery]\n> ## A heading",
      "> [!gallery]\n> | a |\n> | - |\n> | b |",
      "> [!gallery]\n> ![[a.png]]\n> text after an image",
      "> [!gallery]\n> ![[Page]]",
      "> [!gallery]\n> ![[a.pdf]]",
      "> [!gallery]\n> ![[a.png]]\n> > [!note] nested",
    ]) {
      expect(blocks(source)).toEqual([]);
      expect(calloutDivs(source).length).toBeGreaterThanOrEqual(1);
    }
  });

  it("does not read a nested callout as a block (top level only)", () => {
    const quoted = "> > [!gallery]\n> > ![[a.png]]";
    const listed = "- > [!gallery]\n  > ![[a.png]]";
    expect(blocks(quoted)).toEqual([]);
    expect(blocks(listed)).toEqual([]);
  });

  it("tells an image line from a page embed, a file link or prose", () => {
    expect(isImageLine("![[a.png]]")).toBe(true);
    expect(isImageLine("![[a.png|300]]")).toBe(true);
    expect(isImageLine("![[folder/a.PNG|Some caption|300]]")).toBe(true);
    expect(isImageLine("![A quiet evening|400](attachments/evening.png)")).toBe(true);
    expect(isImageLine("![x](<a b.png>)")).toBe(true);
    expect(isImageLine('![x](att/a.png "title")')).toBe(true);
    // Escaped brackets in the alt are valid CommonMark; the destination may hold them too.
    expect(isImageLine("![a \\[x\\]](attachments/a&b%20[x].png)")).toBe(true);
    expect(isImageLine("![a \\\\ b](attachments/x.png)")).toBe(true);
    expect(isImageLine("![my photo (1)](attachments/my%20photo%20%281%29.png)")).toBe(true);
    expect(isImageLine("![[Page]]")).toBe(false);
    expect(isImageLine("![[a.pdf]]")).toBe(false);
    expect(isImageLine("plain text")).toBe(false);
    expect(isImageLine("[a link](a.png)")).toBe(false);
  });
});

describe("image blocks: Markdown (format v1.5, D50)", () => {
  const schema = getSchema([StarterKit, Callout, CalloutTitle, ImageBlock, Gallery, Carousel]);
  const d = defaultMarkdownSerializer.nodes;
  const serializer = (kept: (node: PMNode) => string | null) =>
    new MarkdownSerializer(
      {
        ...d,
        image: ((state: never, node: PMNode) => {
          const target = node.attrs.obsidian ?? `![${node.attrs.alt ?? ""}](${node.attrs.src ?? ""})`;
          const targetState = state as unknown as { write: (text: string) => void; closeBlock: (node: PMNode) => void };
          targetState.write(String(target));
          targetState.closeBlock(node);
        }) as never,
        gallery: ((state: never, node: PMNode) => serializeImageBlock(state, node, kept)) as never,
        carousel: ((state: never, node: PMNode) => serializeImageBlock(state, node, kept)) as never,
      },
      defaultMarkdownSerializer.marks,
    );

  const image = (obsidian: string) => schema.node("image", { src: obsidian.slice(3, -2), obsidian });
  const block = (kind: "gallery" | "carousel", attrs: Record<string, unknown>, images: string[]) =>
    schema.node(kind, attrs, images.map(image));
  const out = (kept: (node: PMNode) => string | null, ...nodes: PMNode[]) => serializer(kept).serialize(schema.node("doc", null, nodes));

  it("writes an untouched block back byte for byte", () => {
    const source = "> [!gallery] Weekend photos\n> ![[harbour.png]]\n> ![[meadow.png|300]]";
    const node = block("gallery", { label: "Weekend photos", source }, ["![[harbour.png]]", "![[meadow.png|300]]"]);
    expect(out(() => source, node)).toBe(source);
  });

  it("writes the canonical callout form when edited or created", () => {
    const fresh = block("gallery", { label: "Weekend photos" }, ["![[harbour.png]]", "![[meadow.png]]"]);
    expect(out(() => null, fresh)).toBe("> [!gallery] Weekend photos\n> ![[harbour.png]]\n> ![[meadow.png]]");
    const bare = block("carousel", {}, ["![[a.png]]"]);
    expect(out(() => null, bare)).toBe("> [!carousel]\n> ![[a.png]]");
  });

  it("keeps two blocks apart with a blank line", () => {
    const a = block("gallery", {}, ["![[a.png]]"]);
    const b = block("carousel", {}, ["![[b.png]]"]);
    expect(out(() => null, a, b)).toBe("> [!gallery]\n> ![[a.png]]\n\n> [!carousel]\n> ![[b.png]]");
  });

  it("keeps a Markdown image's title when the block is edited", () => {
    const imageSerialize = (
      ImageBlock.config.addStorage as unknown as () => { markdown: { serialize(state: never, node: PMNode): void } }
    )().markdown.serialize;
    const titled = new MarkdownSerializer(
      {
        ...d,
        image: imageSerialize as never,
        gallery: ((state: never, node: PMNode) => serializeImageBlock(state, node)) as never,
      },
      defaultMarkdownSerializer.marks,
    );
    const img = schema.node("image", { src: "attachments/a.png", alt: "Caption", title: "A title" });
    const node = schema.node("gallery", {}, [img]);
    expect(titled.serialize(schema.node("doc", null, [node]))).toBe('> [!gallery]\n> ![Caption](attachments/a.png "A title")');
  });

  it("holds image blocks only: a paragraph or text is not valid content", () => {
    const gallery = schema.nodes.gallery!;
    const paragraph = schema.nodes.paragraph!.create();
    expect(gallery.validContent(Fragment.from([]))).toBe(true);
    expect(gallery.validContent(Fragment.from([image("![[a.png]]")]))).toBe(true);
    expect(gallery.validContent(Fragment.from([image("![[a.png]]"), image("![[b.png]]")]))).toBe(true);
    expect(gallery.validContent(Fragment.from([paragraph]))).toBe(false);
    expect(gallery.validContent(Fragment.from([schema.text("typed text")]))).toBe(false);
  });
});
