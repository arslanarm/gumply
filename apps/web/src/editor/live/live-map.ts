/**
 * L-E3: map a differing file (a joiner's file or an outside write) onto the
 * live Y document. The phase-2 page merge decides mapping vs conflict; the
 * mapped document is parsed/serialized by the editor itself, and applied to a
 * shadow Y doc first so a mismatch can never half-write the session.
 *
 * `current` is the full page (frontmatter + body); the live Y doc holds the body.
 * Exactly one side maps a change: the joining device for a differing joiner,
 * and the device whose own disk received an outside write. Others just apply
 * the resulting Y updates.
 */
import * as Y from "yjs";
import { prosemirrorToYXmlFragment, yDocToProsemirrorJSON } from "y-prosemirror";
import { parseFrontmatter } from "@gumply/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { mergePage } from "@gumply/sync-engine/merge-page";

export interface LiveMapOptions {
  /** Parse markdown body into the editor's ProseMirror document. */
  parse(markdown: string): PMNode;
  /** Serialize a ProseMirror document exactly as the editor would. */
  serialize(doc: PMNode): string;
  /** Serialize the live Y document's body (same serializer). */
  serializeYDoc(doc: Y.Doc): string;
}

export type LiveMapResult =
  | { mapped: true; merged: string; frontmatter?: unknown }
  | { mapped: false };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** Update the Y fragment from parsed PM nodes, preserving unchanged Y items
 * (a peer's concurrent edit to an untouched block survives). */
function updateFragment(target: Y.Doc, pmDoc: PMNode): void {
  target.transact(() => {
    prosemirrorToYXmlFragment(pmDoc, target.getXmlFragment("prosemirror"));
  });
}

/**
 * `base` = the bytes Gumply last wrote/committed; `current` = the session text
 * now; `other` = the differing/outside bytes. Unmapped means: write the copy
 * and emit `diverged`; the session document is untouched.
 */
export function mapLiveEdit(doc: Y.Doc, base: string, current: string, other: string, options: LiveMapOptions): LiveMapResult {
  const currentNote = parseFrontmatter(current);
  // The caller's `current` must describe the live doc right now; a stale
  // snapshot would erase newer live typing.
  if (options.serializeYDoc(doc).trimEnd() !== currentNote.content.trimEnd()) return { mapped: false };
  const merged = mergePage(encoder.encode(base), encoder.encode(current), encoder.encode(other));
  if (!merged.ok) return { mapped: false };
  const mergedText = decoder.decode(merged.bytes);
  const mergedBody = parseFrontmatter(mergedText).content;
  const mergedNote = parseFrontmatter(mergedText);
  const frontmatterChanged = JSON.stringify(mergedNote.frontmatter) !== JSON.stringify(currentNote.frontmatter);
  if (frontmatterChanged && mergedNote.content.trimEnd() !== currentNote.content.trimEnd()) {
    // Both body and frontmatter changed: leave the whole file to History + copy.
    return { mapped: false };
  }
  if (frontmatterChanged) {
    // The live Y doc has no frontmatter; a frontmatter-only change maps to no
    // body edit and returns the merged frontmatter for main to write.
    return { mapped: true, merged: currentNote.content, frontmatter: mergedNote.frontmatter };
  }
  if (Object.keys(currentNote.frontmatter).length === 0
    && Object.keys(parseFrontmatter(base).frontmatter).length > 0) {
    // A body-only `current` cannot describe a page that has frontmatter.
    return { mapped: false };
  }
  if (mergedNote.content.trimEnd() === currentNote.content.trimEnd()) {
    // No body change: do not broadcast an update or schedule autosave.
    return { mapped: true, merged: currentNote.content };
  }

  let pmDoc: PMNode;
  try {
    pmDoc = options.parse(mergedBody);
  } catch {
    return { mapped: false };
  }
  const expected = options.serialize(pmDoc);
  // The parsed document must reproduce mergePage's merged body exactly.
  if (expected.trimEnd() !== mergedBody.trimEnd()) return { mapped: false };

  const shadow = new Y.Doc();
  Y.applyUpdate(shadow, Y.encodeStateAsUpdate(doc), "live-map-shadow");
  updateFragment(shadow, pmDoc);
  const actual = options.serializeYDoc(shadow);
  shadow.destroy();
  if (actual.trimEnd() !== expected.trimEnd()) return { mapped: false };

  updateFragment(doc, pmDoc);
  return { mapped: true, merged: expected };
}

export interface LiveJoin {
  /** The joiner's file. */
  text: string;
  /** The file as it was when this device left the room, if it was here before. */
  base?: string;
  /** The room's updates, from the one it started with. */
  history?: readonly Uint8Array[];
  /**
   * The version this device last synced. Only when it is the text the room started from is that
   * text known to be older than the file: the file's changes are then its own, on top of it.
   */
  synced?: string;
}

/** Long rooms: how long to look for an earlier state of the room that equals the file. */
const EARLIER_STATE_MS = 1_000;

/**
 * #4mftbax5: what a joiner's file has that the room doesn't. `doc` is the room, and gets the file's
 * own changes when they merge ("merged"). "same": the file has none. "differs": it has some that
 * can't be merged, or nothing tells which side is newer, so the caller keeps a copy.
 *
 * Page texts are compared as the editor writes them, as the room's is. The properties aren't in the
 * room: the file keeps them.
 */
export function mapJoin(doc: Y.Doc, join: LiveJoin, options: LiveMapOptions): "same" | "merged" | "differs" {
  const written = (text: string) => options.serialize(options.parse(parseFrontmatter(text).content)).trimEnd();
  let own: string;
  let base: string | null = null;
  try {
    own = written(join.text);
    if (join.base !== undefined) base = written(join.base);
  } catch {
    return "differs";
  }
  const room = options.serializeYDoc(doc);
  if (own === room.trimEnd()) return "same";

  // Another device that left the room synced the text of that moment, and this file got it. It may
  // hold text since deleted in the room, which a merge would bring back.
  let start: string | null = null;
  if (join.history) {
    const past = new Y.Doc();
    const giveUpAt = Date.now() + EARLIER_STATE_MS;
    try {
      for (const [index, update] of join.history.entries()) {
        Y.applyUpdate(past, update);
        const text = options.serializeYDoc(past).trimEnd();
        if (index === 0) start = text;
        if (text === own) return "same";
        if (Date.now() >= giveUpAt) break;
      }
    } finally {
      past.destroy();
    }
  }
  if (base === null) {
    // The room may have started from a text newer than this file (the starting device hadn't synced
    // it), and a merge would then take it back. Only a file synced at the room's start is merged.
    let synced: string;
    try {
      if (start === null || join.synced === undefined) return "differs";
      synced = written(join.synced);
    } catch {
      return "differs";
    }
    if (synced !== start) return "differs";
    base = start;
  }
  if (own === base) return "same";
  // All three get the same properties, so a text that starts with `---` isn't read as having some.
  const page = (text: string) => `---\nlive: true\n---\n${text}`;
  return mapLiveEdit(doc, page(base), page(room), page(own), options).mapped ? "merged" : "differs";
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
