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
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { BLOCK_SOURCE_ATTR, blockSourcesForGeneration, type ParsedBlockSource } from "./markdown-plugin.js";

const blockSources = new WeakMap<PMNode, string>();

/**
 * The marker attribute. `renderHTML` emits nothing, so copy/paste and the DOM never carry it.
 * Only `parseHTML` reads it, for the initial and merged documents; a pasted slice is stripped in
 * `stripBlockSourceMarkers`.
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
            // Never copy the marker onto a paragraph Enter splits off: that would be a second claim.
            keepOnSplit: false,
            parseHTML: (element: HTMLElement) => element.getAttribute(BLOCK_SOURCE_ATTR),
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
 * Whitespace is not comparable across the two sides: the HTML parse collapses runs of spaces and
 * turns a tab into an atom with no text, so a double space or a tab would otherwise look like a
 * different block. Removing it is safe because the marker pairs by index (never by search), and a
 * slice is only written while the node object is untouched, so a slice can never land on a block
 * whose content the user changed.
 */
function comparableText(text: string): string {
  return text.replace(/\s+/g, "");
}

/** The structurally safe part: the marker names a slice of the same parse. */
function markerSlice(
  raw: unknown,
  sources: readonly ParsedBlockSource[] | undefined,
): { parsed: ParsedBlockSource; index: number } | null {
  const [generationRaw, indexRaw] = String(raw).split(":");
  const generation = Number(generationRaw);
  const index = Number(indexRaw);
  // The slice comes from the parse the marker was made by, not from a "latest" module slot.
  const table = sources ?? blockSourcesForGeneration(generation);
  const parsed = table && Number.isInteger(index) ? table[index] : undefined;
  if (!parsed || parsed.generation !== generation || !Number.isInteger(index)) return null;
  return { parsed, index };
}

/**
 * Pair each marked top-level block with the slice its marker names (#hk7x32zt).
 *
 * **Structural doubt registers nothing** — an unknown index, a marker from another parse, or two
 * blocks claiming one slice: the pairing itself is unsafe.
 *
 * **A per-block doubt only drops that block's slice** — a kind or text mismatch (a double space, a
 * tab), a reference-form link, an empty paragraph. That block is serialised as before; every other
 * untouched block keeps its bytes. One odd block no longer switches byte safety off for the page.
 */
export function registerBlockSources(doc: PMNode, sources?: readonly ParsedBlockSource[]): void {
  const pairs: Array<[PMNode, string]> = [];
  const seen = new Set<number>();
  let valid = true;
  doc.forEach((node) => {
    if (!valid) return;
    if (node.type.name !== "paragraph" && node.type.name !== "heading") return;
    // An empty paragraph is written by empty-lines.ts by its context; a slice would freeze one form.
    if (node.type.name === "paragraph" && node.childCount === 0) return;
    const raw = node.attrs.blockSourceId;
    if (raw === null || raw === undefined) return;
    const found = markerSlice(raw, sources);
    if (!found || seen.has(found.index)) {
      valid = false;
      return;
    }
    seen.add(found.index);
    const { parsed } = found;
    // Per-block skip: this block serialises normally; the rest of the page keeps its slices.
    if (parsed.kind !== node.type.name) return;
    if (comparableText(parsed.text) !== comparableText(node.textContent)) return;
    if (hasReferenceLink(node)) return;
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

/**
 * Strip the marker from a pasted slice (both HTML and Markdown pastes run the same parser). Kept
 * out of `parseHTML`, because a load-time flag in React is unreliable under StrictMode/concurrent
 * renders and the tiptap `immediatelyRender: false` constructor effect.
 */
export function stripBlockSourceMarkers(slice: Slice): Slice {
  const stripFragment = (fragment: Fragment): Fragment => {
    const nodes: PMNode[] = [];
    fragment.forEach((node) => nodes.push(stripNode(node)));
    return Fragment.fromArray(nodes);
  };
  const stripNode = (node: PMNode): PMNode => {
    // Text and leaf atoms never carry the marker; rebuilding a text node is not possible this way.
    if (node.isText || node.isLeaf) return node;
    const content = node.content.size > 0 ? stripFragment(node.content) : node.content;
    const marked = node.type.name === "paragraph" || node.type.name === "heading";
    const attrs = marked ? { ...node.attrs, blockSourceId: null } : node.attrs;
    if (content === node.content && attrs === node.attrs) return node;
    return node.type.create(attrs, content, node.marks);
  };
  return new Slice(stripFragment(slice.content), slice.openStart, slice.openEnd);
}
