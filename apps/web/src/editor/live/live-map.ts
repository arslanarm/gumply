/**
 * L-E3: map a differing file (a joiner's file or an outside write) onto the
 * live Y document. The phase-2 page merge decides mapping vs conflict; the
 * mapped document is parsed/serialized by the editor itself, and applied to a
 * shadow Y doc first so a mismatch can never half-write the session.
 */
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { parseFrontmatter } from "@gumply/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { mergePage } from "@gumply/sync-engine";

export interface LiveMapOptions {
  /** Parse markdown body into the editor's ProseMirror document. */
  parse(markdown: string): PMNode;
  /** Serialize a ProseMirror document exactly as the editor would. */
  serialize(doc: PMNode): string;
  /** Serialize the live Y document's body (same serializer). */
  serializeYDoc(doc: Y.Doc): string;
}

export type LiveMapResult = { mapped: true; merged: string } | { mapped: false };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

function replaceFragment(target: Y.Doc, pmDoc: PMNode): void {
  const temp = prosemirrorToYDoc(pmDoc, "prosemirror");
  const update = Y.encodeStateAsUpdate(temp);
  temp.destroy();
  target.transact(() => {
    const fragment = target.getXmlFragment("prosemirror");
    if (fragment.length > 0) fragment.delete(0, fragment.length);
    Y.applyUpdate(target, update, "live-map");
  });
}

/**
 * `base` = the bytes Gumply last wrote/committed; `current` = the session text
 * now; `other` = the differing/outside bytes. Unmapped means: write the copy
 * and emit `diverged`; the session document is untouched.
 */
export function mapLiveEdit(doc: Y.Doc, base: string, current: string, other: string, options: LiveMapOptions): LiveMapResult {
  const merged = mergePage(encoder.encode(base), encoder.encode(current), encoder.encode(other));
  if (!merged.ok) return { mapped: false };
  const mergedText = decoder.decode(merged.bytes);
  const mergedBody = parseFrontmatter(mergedText).content;
  const mergedNote = parseFrontmatter(mergedText);
  const currentNote = parseFrontmatter(current);
  const frontmatterChanged = JSON.stringify(mergedNote.frontmatter) !== JSON.stringify(currentNote.frontmatter);
  if (frontmatterChanged && mergedNote.content.trimEnd() !== currentNote.content.trimEnd()) {
    // Both body and frontmatter changed: leave the whole file to History + copy.
    return { mapped: false };
  }
  if (frontmatterChanged) {
    // The live Y doc has no frontmatter; a frontmatter-only change maps to no
    // body edit (the caller keeps/writes the file frontmatter separately).
    return { mapped: true, merged: currentNote.content };
  }

  let pmDoc: PMNode;
  try {
    pmDoc = options.parse(mergedBody);
  } catch {
    return { mapped: false };
  }
  const expected = options.serialize(pmDoc);

  const shadow = new Y.Doc();
  Y.applyUpdate(shadow, Y.encodeStateAsUpdate(doc), "live-map-shadow");
  replaceFragment(shadow, pmDoc);
  const actual = options.serializeYDoc(shadow);
  shadow.destroy();
  if (actual.trimEnd() !== expected.trimEnd()) return { mapped: false };

  replaceFragment(doc, pmDoc);
  return { mapped: true, merged: expected };
}

/** Build the options from an editor-like schema + serializer (used by tests and the renderer). */
export function liveMapOptions(schema: { nodeFromJSON(json: unknown): PMNode }, parser: { parse(markdown: string): PMNode } | ((markdown: string) => PMNode), serialize: (doc: PMNode) => string): LiveMapOptions {
  const parse = typeof parser === "function" ? parser : (markdown: string) => parser.parse(markdown);
  return {
    parse,
    serialize,
    serializeYDoc: (doc) => serialize(schema.nodeFromJSON(yDocToProsemirrorJSON(doc, "prosemirror"))),
  };
}
