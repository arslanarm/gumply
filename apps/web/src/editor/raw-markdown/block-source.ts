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
 */
import type { Node as PMNode } from "@tiptap/pm/model";
import type { ParsedBlockSource } from "./markdown-plugin.js";

const blockSources = new WeakMap<PMNode, string>();

/** Pair the last parse's top-level blocks with the freshly parsed document's children. */
export function registerBlockSources(doc: PMNode, sources: readonly ParsedBlockSource[]): void {
  const blocks: PMNode[] = [];
  doc.forEach((child) => {
    if (child.type.name === "paragraph" || child.type.name === "heading") blocks.push(child);
  });
  // Only when every block pairs exactly (count and kind): never guess a near pairing.
  if (blocks.length !== sources.length) return;
  if (blocks.some((node, index) => node.type.name !== sources[index]!.kind)) return;
  blocks.forEach((node, index) => blockSources.set(node, sources[index]!.source));
}

/** The block's source when the same node object is still in the document. */
export function keptBlockSource(node: PMNode): string | null {
  return blockSources.get(node) ?? null;
}
