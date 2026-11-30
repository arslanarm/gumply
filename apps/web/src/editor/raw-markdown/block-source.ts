/**
 * #2e82b7a7: an untouched top-level paragraph or heading is written back from its exact source.
 *
 * D37 byte safety used to depend on every inline construct having its own source attribute (escapes,
 * links, hard breaks, …). Any construct without one — an angle autolink inside `**…**`, `__bold__`,
 * `*` vs `_` emphasis — was canonicalised on the next save, even in a block the user never touched.
 *
 * ProseMirror nodes are immutable: editing one block replaces that block and its ancestors, and
 * every untouched sibling keeps the same node object. So the parsed source is remembered by node
 * identity, as untouched table rows already are (#7witbbun): the same object ⇒ write its source;
 * an edited block is a new object ⇒ normal serialization.
 *
 * The pairing is by a marker the parser puts on each top-level paragraph/heading (`data-md-source-id`),
 * not by document order: a source block that becomes two nodes, or disappears (an empty line, an
 * embed), would otherwise shift every later slice onto its neighbour and write the wrong text.
 */
import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { BLOCK_SOURCE_ATTR, type ParsedBlockSource } from "./markdown-plugin.js";

const blockSources = new WeakMap<PMNode, string>();

/**
 * Parse the marker only while a page is being loaded (or an editor remounted), never for pasted
 * text: the paste parser runs the same pipeline and would otherwise leave `blockSourceId` on
 * pasted paragraphs, making otherwise identical paragraphs unequal.
 */
let acceptMarkers = false;

export function beginBlockSourceLoad(): void {
  acceptMarkers = true;
}

export function endBlockSourceLoad(): void {
  acceptMarkers = false;
}

/**
 * The marker attribute. `renderHTML` emits nothing, so copy/paste and the DOM never carry it.
 * Only `parseHTML` reads it, for the initial and merged documents.
 */
export const MarkdownBlockSource = Extension.create({
  name: "markdownBlockSource",
  addGlobalAttributes() {
    return [
      {
        types: ["paragraph", "heading"],
        attributes: {
          blockSourceId: {
            default: null,
            parseHTML: (element: HTMLElement) =>
              acceptMarkers ? element.getAttribute(BLOCK_SOURCE_ATTR) : null,
            renderHTML: () => ({}),
          },
        },
      },
    ];
  },
});

/** A link written as a reference (`[x][ref]`, `[ref][]`, `[ref]`): its definition is a separate block. */
function hasReferenceLink(node: PMNode): boolean {
  let found = false;
  node.descendants((child) => {
    for (const mark of child.marks) {
      if (mark.type.name !== "link" || typeof mark.attrs.markdownSource !== "string") continue;
      try {
        const tail = String((JSON.parse(mark.attrs.markdownSource) as { tail?: string }).tail ?? "");
        if (tail === "" || tail === "[]" || tail.startsWith("[")) found = true;
      } catch {
        // A malformed source never counts as a reference form.
      }
    }
    return !found;
  });
  return found;
}

/**
 * Pair each top-level block with the slice its marker names. Registers nothing on any mismatch
 * (a duplicate marker, an unknown index, a kind that doesn't match): never a near-pair guess.
 * A slice no node claims is fine — that block vanished (e.g. an empty line).
 */
export function registerBlockSources(doc: PMNode, sources: readonly ParsedBlockSource[]): void {
  const pairs: Array<[PMNode, string]> = [];
  const seen = new Set<number>();
  let valid = true;
  doc.forEach((node) => {
    if (!valid) return;
    if (node.type.name !== "paragraph" && node.type.name !== "heading") return;
    const raw = node.attrs.blockSourceId;
    if (raw === null || raw === undefined) return;
    const [generationRaw, indexRaw] = String(raw).split(":");
    const index = Number(indexRaw);
    const parsed = Number.isInteger(index) ? sources[index] : undefined;
    if (
      !parsed ||
      parsed.generation !== Number(generationRaw) ||
      parsed.kind !== node.type.name ||
      parsed.text !== node.textContent ||
      hasReferenceLink(node) ||
      seen.has(index)
    ) {
      valid = false;
      return;
    }
    seen.add(index);
    pairs.push([node, parsed.source]);
  });
  if (!valid) return;
  for (const [node, source] of pairs) blockSources.set(node, source);
}

/**
 * The block's source when the same node object is still in the document. Do not add an
 * attrs-only path (e.g. rewriting every block with `setNodeMarkup`): identity means the content is
 * the parsed content only while no attribute or child changed; such a transaction makes new nodes.
 */
export function keptBlockSource(node: PMNode): string | null {
  return blockSources.get(node) ?? null;
}

/**
 * Nit 5 (#2e82b7a7 review): `normalizeEditorMarkdown` turns every `\[\[` into `[[` after the
 * whole document is serialized. A slice is meant to be byte-exact, so an escaped literal `\[\[`
 * in it is protected with sentinels around that post-pass and restored straight after.
 */
export const SLICE_ESCAPED_OPEN = "\u0000gumply-slice-open\u0000";
export const SLICE_ESCAPED_CLOSE = "\u0000gumply-slice-close\u0000";

export function protectSliceEscapes(source: string): string {
  return source.replace(/\\\[\\\[/g, SLICE_ESCAPED_OPEN).replace(/\\\]\\\]/g, SLICE_ESCAPED_CLOSE);
}

export function restoreSliceEscapes(markdown: string): string {
  return markdown.replaceAll(SLICE_ESCAPED_OPEN, "\\[\\[").replaceAll(SLICE_ESCAPED_CLOSE, "\\]\\]");
}
