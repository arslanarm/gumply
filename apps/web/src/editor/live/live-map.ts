/**
 * L-E3: map a differing file (a joiner's file or an outside write) onto the
 * live Y document as edits. Diff3 by line decides mapping vs conflict; the
 * applied edits are block-level XmlText replacements so concurrent edits in
 * other blocks survive.
 */
import * as Y from "yjs";
import { diff3Lines } from "@gumply/sync-engine";

export type LiveMapResult = { mapped: true; merged: string } | { mapped: false };

function blocks(markdown: string): string[] {
  return markdown.replace(/\n+$/, "").split(/\n{2,}/);
}

function plain(text: string): string {
  // Whitespace-insensitive: Yjs joins soft line breaks without a gap.
  return text.replace(/[*_`#>\\\s]/g, "");
}

function elementText(node: Y.XmlElement): string {
  return node.toString().replace(/<[^>]+>/g, "");
}

/** Apply the block differences between `from` and `to` to the Y doc; false if unmappable. */
function applyBlocks(doc: Y.Doc, from: string, to: string): boolean {
  const before = blocks(from);
  const after = blocks(to);
  if (before.length !== after.length) return false;
  const fragment = doc.getXmlFragment("prosemirror");
  const targets: Array<[Y.XmlText, string]> = [];
  for (let index = 0; index < before.length; index += 1) {
    if (before[index] === after[index]) continue;
    const want = plain(before[index]!);
    let found: Y.XmlElement | null = null;
    for (let j = 0; j < fragment.length; j += 1) {
      const child = fragment.get(j);
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName !== "paragraph" && child.nodeName !== "heading") continue;
      if (plain(elementText(child)) !== want) continue;
      if (found) return false;
      found = child;
    }
    if (!found) return false;
    const text = found.get(found.length - 1);
    if (!(text instanceof Y.XmlText)) return false;
    targets.push([text, after[index]!]);
  }
  for (const [text, replacement] of targets) {
    text.delete(0, text.length);
    text.insert(0, replacement);
  }
  return true;
}

/**
 * `base` = the bytes Gumply last wrote/committed; `current` = the session text
 * now; `other` = the differing file/outside bytes. Returns unmapped when diff3
 * conflicts or the merged lines cannot be placed on the Y document.
 */
export function mapLiveEdit(doc: Y.Doc, base: string, current: string, other: string): LiveMapResult {
  const norm = (text: string) => text.replace(/\r\n/g, "\n");
  const mergedLines = diff3Lines(norm(base).split("\n"), norm(current).split("\n"), norm(other).split("\n"));
  if (mergedLines === null) return { mapped: false };
  const merged = mergedLines.join("\n");
  if (!applyBlocks(doc, current, merged)) return { mapped: false };
  return { mapped: true, merged };
}
