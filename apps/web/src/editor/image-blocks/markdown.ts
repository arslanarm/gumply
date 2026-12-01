/**
 * Image gallery and carousel blocks in Markdown (format v1.5, D50,
 * plan/image-blocks): Obsidian callouts whose type is exactly `gallery` or
 * `carousel` and whose body is nothing but ordinary image lines.
 *
 *   > [!gallery] Weekend photos
 *   > ![[harbour.png]]
 *   > ![[meadow.png|300]]
 *   > ![A quiet evening|400](attachments/evening.png)
 *
 * Only that exact form becomes a block: the type is lower-case, there is no
 * fold marker (`-`/`+`), it sits at the top level of the page or directly in a
 * column, and every non-blank body line is an image line. Anything else stays a normal callout,
 * byte for byte (the near-miss rule of [[spec/columns]]); an older Gumply,
 * Obsidian and GitHub read the same bytes as a callout holding images.
 *
 * The block keeps the callout's exact source, so an untouched block is written
 * back as read (D37). An edited block writes the canonical callout form.
 */

/* markdown-it is untyped here (see the callout plugin). */
/* eslint-disable @typescript-eslint/no-explicit-any */

import { isWikilinkInner } from "@gumply/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { CalloutSerializerState } from "../callout/markdown.js";

export const GALLERY_ATTR = "data-gumply-image-block";
export const GALLERY_LABEL_ATTR = "data-image-block-label";
export const GALLERY_SOURCE_ATTR = "data-md-image-block-source";

export type ImageBlockKind = "gallery" | "carousel";

/** The image extensions an Obsidian embed must use to count as an image line. */
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg", "ico"]);

const MARKDOWN_IMAGE = /^!\[(?:\\[\s\S]|[^\\\]])*\]\((?:<[^<>]*>|[^()\s]+)(?:\s+"[^"]*")?\)$/;

/** The target of an Obsidian image embed line, or null (the shared wikilink syntax). */
function obsidianImageTarget(line: string): string | null {
  if (!line.startsWith("![[") || !line.endsWith("]]")) return null;
  const inner = line.slice(3, -2);
  return isWikilinkInner(inner) ? embedTarget(inner) : null;
}

/** The target of an Obsidian embed, before an alias/size (`photo.png|300`). */
function embedTarget(inner: string): string {
  return (inner.split("|")[0] ?? "").trim();
}

/** An ordinary image line: an Obsidian image embed or a Markdown image. */
export function isImageLine(line: string): boolean {
  const text = line.trim();
  const target = obsidianImageTarget(text);
  if (target !== null) {
    const extension = target.slice(target.lastIndexOf(".") + 1).toLowerCase();
    return IMAGE_EXTENSIONS.has(extension);
  }
  return MARKDOWN_IMAGE.test(text);
}

/** The kind an exact-form head names, or null for any other callout head. */
export function imageBlockKind(type: string, fold: string): ImageBlockKind | null {
  if (fold !== "") return null;
  return type === "gallery" || type === "carousel" ? type : null;
}

/** The marker line a canonical block writes. */
export function imageBlockMarker(kind: ImageBlockKind, label: string): string {
  return `[!${kind}]${label ? ` ${label}` : ""}`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export interface ImageBlockMeta {
  kind: ImageBlockKind;
  label: string;
  /** The callout's exact source, relative to its nesting. */
  source: string;
  /** The body's image lines, with the callout's own `> ` marker removed. */
  images: string[];
}

/**
 * Try to read a callout as an image block. `source` is the callout's own
 * source (without its quote markers); the body must be blank lines and image
 * lines only, with at least one image.
 */
export function readImageBlock(kind: ImageBlockKind, label: string, source: string): ImageBlockMeta | null {
  const lines = source.split("\n").slice(1).map((line) => line.replace(/^[ \t]*>[ \t]?/, ""));
  const images: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (!isImageLine(line)) return null;
    images.push(line.trim());
  }
  return { kind, label, source, images };
}

/** Install the block renderer (the parser side lives in the callout rule). */
export function installImageBlockRenderer(md: any): void {
  if (md.__gumplyImageBlocks) return;
  md.__gumplyImageBlocks = true;
  md.renderer.rules.gumply_image_block_open = (tokens: any[], index: number) => {
    const meta = tokens[index].meta as ImageBlockMeta | undefined;
    if (!meta) return "";
    const label = meta.label ? ` ${GALLERY_LABEL_ATTR}="${escapeAttr(meta.label)}"` : "";
    return `<div ${GALLERY_ATTR}="${meta.kind}"${label} ${GALLERY_SOURCE_ATTR}="${escapeAttr(meta.source)}">\n`;
  };
  md.renderer.rules.gumply_image_block_close = () => "</div>\n";
}

/**
 * Write an image block. `kept` returns the source it was read from while the
 * node is unchanged (byte-for-byte, D37), else null for the canonical form.
 */
export function serializeImageBlock(
  state: CalloutSerializerState,
  node: PMNode,
  kept?: (node: PMNode) => string | null,
): void {
  const source = kept?.(node) ?? null;
  if (source !== null) {
    state.text(source, false);
    state.closeBlock(node);
    return;
  }
  const kind = String(node.type.name) as ImageBlockKind;
  const label = String(node.attrs.label ?? "");
  state.wrapBlock("> ", null, node, () => {
    state.write(imageBlockMarker(kind, label));
    if (node.childCount === 0) return;
    state.ensureNewLine();
    // The image serializer closes each image block. Clearing `closed` between
    // them keeps consecutive images on their own `> ` lines instead of the
    // block separator's blank `>` line.
    node.forEach((child, _offset, index) => {
      state.render(child, node, index);
      (state as unknown as { closed: unknown }).closed = null;
      if (index < node.childCount - 1) state.ensureNewLine();
    });
  });
}
