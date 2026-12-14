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
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { mergePage } from "@gumply/sync-engine/merge-page";
import { withoutBlockSourceMarkers } from "../raw-markdown/block-source.js";

export interface LiveMapOptions {
  /** Parse markdown body into the editor's ProseMirror document. */
  parse(markdown: string): PMNode;
  /** Serialize a ProseMirror document exactly as the editor would. */
  serialize(doc: PMNode): string;
  /** Serialize the live Y document's body (same serializer). */
  serializeYDoc(doc: Y.Doc): string;
  /** The live Y document as the editor's document (for the exact path, #ifm8nta3). */
  readYDoc?(doc: Y.Doc): PMNode;
}

/** The editor documents a `mapLiveEdit` text side was written from. */
export interface LiveMapDocs {
  /** The document `other` was written from. */
  other: PMNode;
  /** The document `base` was written from. */
  base?: PMNode;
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
 * A page body as compared here: only the final line breaks don't count. Spaces and tabs at the end
 * of the last block are text the person typed (#3x9jnvwb), so they count like any other.
 */
const body = (text: string): string => text.replace(/\n+$/, "");

/** The same fence as `parseFrontmatter`'s. */
const FENCE = /^---\s*$/;

/**
 * A page's text after its properties, exactly as written. `parseFrontmatter(…).content` drops
 * trailing whitespace, which here is text the person typed (#3x9jnvwb); the properties are still
 * read with `parseFrontmatter`.
 */
function exactBody(raw: string): string {
  const text = raw.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  const lines = text.split("\n");
  if (!FENCE.test(lines[0] ?? "")) return text;
  const end = lines.findIndex((line, index) => index > 0 && FENCE.test(line));
  if (end === -1) return text;
  return lines.slice(end + 1).join("\n").replace(/^\n+/, "");
}

/** Where `side` differs from `base` in top-level blocks: base's `[from, to)` became side's `[from, sideTo)`. */
function changedBlocks(base: PMNode, side: PMNode): { from: number; to: number; sideTo: number } {
  const b = base.childCount;
  const s = side.childCount;
  // Each parse marks its blocks with its own generation: not content (see withoutBlockSourceMarkers).
  const eq = (i: number, j: number) => withoutBlockSourceMarkers(base.child(i)).eq(withoutBlockSourceMarkers(side.child(j)));
  let from = 0;
  while (from < b && from < s && eq(from, from)) from += 1;
  let same = 0;
  while (same < b - from && same < s - from && eq(b - 1 - same, s - 1 - same)) same += 1;
  return { from, to: b - same, sideTo: s - same };
}

/**
 * #ifm8nta3: `own`'s changed blocks, as the editor holds them, put into the room's document. Only
 * when each side changed one run of blocks and the runs don't overlap: otherwise null, and the
 * caller reads the merge back from markdown. `mergePage` decides what merges: the result must
 * write exactly its merge, or nothing is mapped.
 */
function mergeBlocks(base: PMNode, room: PMNode, own: PMNode): PMNode | null {
  const r = changedBlocks(base, room);
  const o = changedBlocks(base, own);
  const blocks = (node: PMNode, from: number, to: number) => {
    const out: PMNode[] = [];
    for (let i = from; i < to; i += 1) out.push(node.child(i));
    return out;
  };
  const apart = (first: typeof r, second: typeof r) => first.to <= second.from;
  const shift = room.childCount - base.childCount;
  let children: PMNode[];
  if (apart(o, r)) {
    children = [...blocks(room, 0, o.from), ...blocks(own, o.from, o.sideTo), ...blocks(room, o.to, room.childCount)];
  } else if (apart(r, o)) {
    children = [...blocks(room, 0, o.from + shift), ...blocks(own, o.from, o.sideTo), ...blocks(room, o.to + shift, room.childCount)];
  } else {
    return null;
  }
  return room.copy(Fragment.fromArray(children));
}

/** A body's last line, and the whitespace at its end (which `mergePage` doesn't see). */
function lastLine(text: string): { line: string; tail: string } {
  const all = body(exactBody(text));
  const trimmed = all.replace(/\s+$/, "");
  return { line: trimmed.slice(trimmed.lastIndexOf("\n") + 1), tail: all.slice(trimmed.length) };
}

/**
 * The whitespace that ends the merged body (#3x9jnvwb). `mergePage` merges bodies with their end
 * trimmed, so a space typed at the end of the last line is invisible to it: decide it here, as a
 * merge of its own. The side that changed it wins; both changing it differently, or the merged last
 * line not being that side's, is no mapping (never a space dropped or moved).
 */
function mergedTail(base: string, current: string, other: string, merged: string): string | null {
  const [b, c, o, m] = [lastLine(base), lastLine(current), lastLine(other), lastLine(merged)];
  if (o.tail === b.tail) return c.tail === "" || m.line === c.line ? c.tail : null;
  if (c.tail !== b.tail && c.tail !== o.tail) return null;
  return m.line === o.line ? o.tail : null;
}

/**
 * `base` = the bytes Gumply last wrote/committed; `current` = the session text
 * now; `other` = the differing/outside bytes. Unmapped means: write the copy
 * and emit `diverged`; the session document is untouched.
 *
 * `docs`, when given, are the editor documents `other` (and `base`) were written from. When the merge
 * comes out as exactly `other`, that document itself goes into the session, not `other` parsed back:
 * markdown drops whitespace at a block's start and end, which the person typed (#3x9jnvwb). When it
 * doesn't, `other`'s changed blocks go into the session's document as they are (#ifm8nta3), when
 * each side changed one run of blocks apart from the other's. Only otherwise is the merge parsed
 * from markdown. Whichever document is used must reproduce the merged text exactly, whitespace
 * included, or nothing is mapped.
 */
export function mapLiveEdit(doc: Y.Doc, base: string, current: string, other: string, options: LiveMapOptions, docs?: LiveMapDocs): LiveMapResult {
  const currentNote = parseFrontmatter(current);
  // The caller's `current` must describe the live doc right now; a stale
  // snapshot would erase newer live typing.
  const currentBody = exactBody(current);
  if (body(options.serializeYDoc(doc)) !== body(currentBody)) return { mapped: false };
  const merged = mergePage(encoder.encode(base), encoder.encode(current), encoder.encode(other));
  if (!merged.ok) return { mapped: false };
  const mergedText = decoder.decode(merged.bytes);
  const tail = mergedTail(base, current, other, mergedText);
  if (tail === null) return { mapped: false };
  const mergedBody = body(exactBody(mergedText)).replace(/\s+$/, "") + tail;
  const mergedNote = parseFrontmatter(mergedText);
  const frontmatterChanged = JSON.stringify(mergedNote.frontmatter) !== JSON.stringify(currentNote.frontmatter);
  if (frontmatterChanged && body(mergedBody) !== body(currentBody)) {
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
  if (body(mergedBody) === body(currentBody)) {
    // No body change: do not broadcast an update or schedule autosave.
    return { mapped: true, merged: currentNote.content };
  }

  const blockMerge = () => docs?.base && options.readYDoc ? mergeBlocks(docs.base, options.readYDoc(doc), docs.other) : null;
  let pmDoc: PMNode;
  let merge: PMNode | null = null;
  if (docs && body(options.serialize(docs.other)) === body(mergedBody)) {
    pmDoc = docs.other;
  } else if ((merge = blockMerge()) !== null) {
    pmDoc = merge;
  } else {
    try {
      pmDoc = options.parse(mergedBody);
    } catch {
      return { mapped: false };
    }
  }
  const expected = options.serialize(pmDoc);
  // The document must reproduce mergePage's merged body exactly.
  if (body(expected) !== body(mergedBody)) return { mapped: false };

  const shadow = new Y.Doc();
  Y.applyUpdate(shadow, Y.encodeStateAsUpdate(doc), "live-map-shadow");
  updateFragment(shadow, pmDoc);
  const actual = options.serializeYDoc(shadow);
  shadow.destroy();
  if (body(actual) !== body(expected)) return { mapped: false };

  updateFragment(doc, pmDoc);
  return { mapped: true, merged: expected };
}

/**
 * #y5vqbz24: an outside write comes as text only, so its documents are the editor's reading of the
 * base and the outside text. With them the merge puts only the outside change's blocks into the
 * room's document: a block someone is typing in keeps what markdown can't say (a space typed at a
 * line's end). Undefined when either doesn't parse: the merge is then read from markdown, as before.
 */
export function outsideDocs(base: string, other: string, options: LiveMapOptions): LiveMapDocs | undefined {
  try {
    return { base: options.parse(exactBody(base)), other: options.parse(exactBody(other)) };
  } catch {
    return undefined;
  }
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
  // #fd78ftkj: as for an outside write (#y5vqbz24), only the file's changed blocks go into the room, so
  // what markdown can't say in the room's own blocks (a space typed at a line's end) stays.
  return mapLiveEdit(doc, page(base), page(room), page(own), options, outsideDocs(page(base), page(own), options)).mapped ? "merged" : "differs";
}

/** Build the options from an editor-like schema + serializer (used by tests and the renderer). */
export function liveMapOptions(schema: { nodeFromJSON(json: unknown): PMNode }, parser: { parse(markdown: string): PMNode } | ((markdown: string) => PMNode), serialize: (doc: PMNode) => string): LiveMapOptions {
  const parse = typeof parser === "function" ? parser : (markdown: string) => parser.parse(markdown);
  const readYDoc = (doc: Y.Doc) => schema.nodeFromJSON(yDocToProsemirrorJSON(doc, "prosemirror"));
  return {
    parse,
    serialize,
    serializeYDoc: (doc) => serialize(readYDoc(doc)),
    readYDoc,
  };
}
