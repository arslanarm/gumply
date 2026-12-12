/**
 * #7igefiqq: keep this device's own edits that another device's concurrent structure change
 * deleted with it.
 *
 * Yjs has no move: y-prosemirror turns Tab, Shift+Tab or a Backspace join into "delete the old
 * element, insert a copy". What this device put inside that element at the same moment (typing,
 * or its own Tab's copy of the next item) is deleted along with it, on every device, and no
 * conflict copy keeps it.
 *
 * The rule (@lead): each device rescues only its OWN inserts, and only those deleted as a side
 * effect of a remote update: items of this client deleted while applying the update although the
 * update's own delete set doesn't name them (the other device hadn't seen them). Text has one
 * author, so nothing is rescued twice. A deliberate delete names the items it saw and is kept.
 *
 * Where it goes: typed text back into the other device's copy of its block, when that copy is
 * found unambiguously; otherwise blocks at the place of the deleted ancestor, at its level
 * (wrapped or unwrapped to fit); and as a last resort a paragraph at the end of the page. The
 * rescue is this device's edit (it reaches the others like any typing) but not an undo step.
 *
 * When: once the remote updates have been quiet for a moment (RESCUE_QUIET_MS). An update is one
 * local edit of the other device, so its second Tab, which says it moved the same item too, can
 * come after the one that took this device's copy: deciding at once would bring it back twice.
 */
import * as Y from "yjs";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "y-prosemirror";

type YParent = Y.XmlElement | Y.XmlFragment;

interface Anchor {
  /** The nearest ancestor still alive, and its deleted child the lost edit was in (by id: the
   * struct may be merged with its neighbours once deleted). */
  parent: YParent;
  child: Y.ID;
}

export type Rescue =
  | { kind: "text"; text: string; known: string; offset: number; anchor: Anchor }
  | { kind: "block"; json: Record<string, unknown>; text: string; anchor: Anchor; repair?: true; within?: string[] };

export interface RescueReport {
  rescue: Rescue;
  placed: "copy" | "place" | "end" | "lost";
}

interface DeleteRange { clock: number; len: number }

/** The ranges an update deletes on purpose: the items its author saw and removed. */
function explicitDeletes(update: Uint8Array): Map<number, DeleteRange[]> {
  const ds = Y.decodeUpdate(update).ds as unknown as { clients: Map<number, DeleteRange[]> };
  return ds.clients;
}

function named(explicit: Map<number, DeleteRange[]>, id: Y.ID): boolean {
  const ranges = explicit.get(id.client);
  if (!ranges) return false;
  return ranges.some((range) => id.clock >= range.clock && id.clock < range.clock + range.len);
}

/** Last value of a map entry, deleted or not (still there until the transaction's GC). */
function mapValue(item: Y.Item): unknown {
  const content = item.content.getContent();
  return content[content.length - 1];
}

/**
 * ProseMirror JSON for a deleted Y element, with what was deleted in this transaction (a
 * collateral delete takes the whole subtree) and not what was deleted before.
 */
/** The Y item a text block's JSON was made from (to tell items with the same text apart). */
const jsonIds = new WeakMap<object, Y.ID>();

function elementJson(type: Y.XmlElement, gone: Set<Y.Item>): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};
  for (const [key, item] of (type as unknown as { _map: Map<string, Y.Item> })._map) {
    if (item.deleted && !gone.has(item)) continue;
    const value = mapValue(item);
    if (value !== null && value !== undefined && key !== "ychange") attrs[key] = value;
  }
  const content: unknown[] = [];
  for (let n = (type as unknown as { _start: Y.Item | null })._start; n; n = n.right) {
    if (n.deleted && !gone.has(n)) continue;
    if (!(n.content instanceof Y.ContentType)) continue;
    const child = n.content.type;
    if (child instanceof Y.XmlElement) content.push(elementJson(child, gone));
    else if (child instanceof Y.XmlText) content.push(...textJson(child, gone));
  }
  const json = { type: type.nodeName, ...(Object.keys(attrs).length > 0 ? { attrs } : {}), ...(content.length > 0 ? { content } : {}) };
  if (type._item) jsonIds.set(json, type._item.id);
  return json;
}

/** Text nodes with their marks (y-prosemirror keeps a mark as a format named after it). */
function textJson(type: Y.XmlText, gone: Set<Y.Item>): unknown[] {
  const out: Array<{ type: "text"; text: string; marks?: unknown[] }> = [];
  const formats = new Map<string, unknown>();
  for (let n = (type as unknown as { _start: Y.Item | null })._start; n; n = n.right) {
    if (n.deleted && !gone.has(n)) continue;
    if (n.content instanceof Y.ContentFormat) {
      const { key, value } = n.content as unknown as { key: string; value: unknown };
      if (value === null) formats.delete(key);
      else formats.set(key, value);
    } else if (n.content instanceof Y.ContentString) {
      const text = (n.content as unknown as { str: string }).str;
      if (!text) continue;
      const marks = [...formats].map(([name, value]) => ({ type: name, ...(value && typeof value === "object" && Object.keys(value).length > 0 ? { attrs: value } : {}) }));
      out.push({ type: "text", text, ...(marks.length > 0 ? { marks } : {}) });
    }
  }
  return out;
}

function jsonText(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const node = json as { text?: string; content?: unknown[] };
  if (typeof node.text === "string") return node.text;
  return (node.content ?? []).map(jsonText).join(node.content?.some((c) => (c as { type?: string }).type !== "text") ? "\n" : "");
}

/** The nearest live ancestor of `item`, and its (deleted) child that holds `item`. */
function anchorOf(item: Y.Item): Anchor | null {
  let child = item;
  let parent = child.parent as Y.AbstractType<unknown>;
  while (parent._item && parent._item.deleted) {
    child = parent._item;
    parent = child.parent as Y.AbstractType<unknown>;
  }
  if (!(parent instanceof Y.XmlElement) && !(parent instanceof Y.XmlFragment)) return null;
  return { parent, child: child.id };
}

/**
 * The node types of the deleted elements `item` was in, innermost first, up to its anchor's live
 * parent: a list item whose list went with it goes back in a list of that kind (#qbhjkdc5).
 */
function deletedAround(item: Y.Item): string[] {
  const out: string[] = [];
  for (let parent = item.parent as Y.AbstractType<unknown>; parent._item && parent._item.deleted; parent = parent._item.parent as Y.AbstractType<unknown>) {
    if (parent instanceof Y.XmlElement) out.push(parent.nodeName);
  }
  return out;
}

/** Where the anchor's child is now among its parent's live children (null: it isn't there). */
function indexOf(anchor: Anchor): number | null {
  const { client, clock } = anchor.child;
  let index = 0;
  for (let n = (anchor.parent as unknown as { _start: Y.Item | null })._start; n; n = n.right) {
    if (n.id.client === client && clock >= n.id.clock && clock < n.id.clock + n.length) return index;
    if (!n.deleted && n.countable) index += 1;
  }
  return null;
}

/** The text of a Y element that holds text directly (a paragraph, a heading), else null. */
function blockText(type: Y.XmlElement, gone: Set<Y.Item>): string | null {
  let text: string | null = null;
  for (let n = (type as unknown as { _start: Y.Item | null })._start; n; n = n.right) {
    if (n.deleted && !gone.has(n)) continue;
    if (n.content instanceof Y.ContentType && n.content.type instanceof Y.XmlText) {
      text = (text ?? "") + textJson(n.content.type, gone).map((node) => (node as { text: string }).text).join("");
    }
  }
  return text;
}

/**
 * What this device's own edits did to text blocks, by Yjs id: the text of the blocks it deleted
 * (GC'd once the edit ends), and for each block it made as a copy of one it deleted in the same
 * edit (a Tab, a Shift+Tab) the originals it stands for, nearest first. Identity, not text: two
 * items may read the same ("TODO", "Yes").
 */
interface OwnMemory {
  texts: Map<string, string>;
  origins: Map<string, string[]>;
}

const ownMemory = new WeakMap<Y.Doc, OwnMemory>();
const OWN_KEPT = 4000;
const idKey = (id: Y.ID) => `${id.client}:${id.clock}`;

function capped<V>(map: Map<string, V>, key: string, value: V): void {
  map.set(key, value);
  if (map.size > OWN_KEPT) map.delete(map.keys().next().value!);
}

/** Text blocks among `gone` (deleted in this transaction), with their text. */
function goneBlocks(gone: Set<Y.Item>): Array<{ item: Y.Item; text: string }> {
  const blocks: Array<{ item: Y.Item; text: string }> = [];
  for (const item of gone) {
    if (!(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlElement)) continue;
    const text = blockText(item.content.type, gone);
    if (text) blocks.push({ item, text });
  }
  return blocks;
}

/**
 * Remember what this device's edits delete and copy (see OwnMemory). Call once per doc, before any
 * local edit.
 */
export function watchOwnDeletes(doc: Y.Doc): void {
  if (ownMemory.has(doc)) return;
  const memory: OwnMemory = { texts: new Map(), origins: new Map() };
  ownMemory.set(doc, memory);
  doc.on("afterTransaction", (tr: Y.Transaction) => {
    if (!tr.local) return;
    const gone = new Set<Y.Item>();
    Y.iterateDeletedStructs(tr, tr.deleteSet, (struct) => {
      if (struct instanceof Y.Item) gone.add(struct);
    });
    const deleted = goneBlocks(gone);
    for (const { item, text } of deleted) capped(memory.texts, idKey(item.id), text);
    if (deleted.length === 0) return;
    // The copies this edit made: a new block whose text one (and only one) deleted block had.
    const from = tr.beforeState.get(doc.clientID) ?? 0;
    const to = tr.afterState.get(doc.clientID) ?? 0;
    for (let clock = from; clock < to;) {
      const item = itemAt(doc, Y.createID(doc.clientID, clock));
      if (!item) break;
      clock = item.id.clock + item.length;
      if (item.deleted || !(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlElement)) continue;
      const text = blockText(item.content.type, new Set());
      if (!text) continue;
      const sources = deleted.filter((block) => block.text === text);
      if (sources.length !== 1) continue;
      const source = idKey(sources[0]!.item.id);
      capped(memory.origins, idKey(item.id), [source, ...(memory.origins.get(source) ?? [])]);
    }
  });
}

/** What the remote updates of one quiet window said: the text blocks they deleted on purpose (by
 * id), and the text blocks they made that were alive when they came. A copy is a block whose text
 * a block the same update deleted had (a move), one per such block; the others are fresh (typing,
 * a rescue). */
interface Window {
  named: Map<string, string>;
  copies: Array<{ id: Y.ID; text: string; fresh: boolean; rescue: boolean }>;
}

const emptyWindow = (): Window => ({ named: new Map(), copies: [] });

/**
 * Note which text blocks `update` deleted on purpose and which it made. `had`: this device's state
 * vector before the update. Only what is new here was made by it: a whole state (a resume) carries
 * every block, and taking the old ones for copies would count them as the other device's (#qbhjkdc5).
 */
function noteUpdate(window: Window, doc: Y.Doc, update: Uint8Array, explicit: Map<number, DeleteRange[]>, gone: Set<Y.Item>, had: Map<number, number>): void {
  // How many blocks of each text this update deleted on purpose: as many of the blocks it made with
  // that text are copies (a move, or y-prosemirror re-creating a neighbour); the rest are fresh.
  // `replaced` counts only what was alive here: an update may carry deletes this device made itself
  // (a full delete set), which tell nothing about whether its new blocks are a rescue.
  const moved = new Map<string, number>();
  const replaced = new Map<string, number>();
  const move = (text: string) => moved.set(text, (moved.get(text) ?? 0) + 1);
  for (const { item, text } of goneBlocks(gone)) {
    if (!named(explicit, item.id)) continue;
    window.named.set(idKey(item.id), text);
    move(text);
    replaced.set(text, (replaced.get(text) ?? 0) + 1);
  }
  // Originals this device had already deleted itself (its own move of the same item).
  const memory = ownMemory.get(doc);
  if (memory) {
    for (const [client, ranges] of explicit) {
      for (const range of ranges) {
        for (let clock = range.clock; clock < range.clock + Math.min(range.len, 10_000); clock += 1) {
          const key = idKey(Y.createID(client, clock));
          const text = memory.texts.get(key);
          if (!text) continue;
          window.named.set(key, text);
          move(text);
        }
      }
    }
  }
  const structs = Y.decodeUpdate(update).structs as unknown as Array<{ id: Y.ID; length: number }>;
  for (const struct of structs) {
    if (struct.id.client === doc.clientID) continue;
    const from = Math.max(struct.id.clock, had.get(struct.id.client) ?? 0);
    for (let clock = from; clock < struct.id.clock + Math.min(struct.length, 10_000); clock += 1) {
      const item = itemAt(doc, Y.createID(struct.id.client, clock));
      if (!item || item.id.clock !== clock || !(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlElement)) continue;
      // A copy that landed in what this device had already deleted is a GC stub: nothing to read,
      // and it can't be alive.
      if (item.deleted) continue;
      const text = blockText(item.content.type, gone);
      if (!text) continue;
      const left = moved.get(text) ?? 0;
      if (left > 0) moved.set(text, left - 1);
      const kept = replaced.get(text) ?? 0;
      if (kept > 0) replaced.set(text, kept - 1);
      window.copies.push({ id: item.id, text, fresh: left === 0, rescue: kept === 0 });
    }
  }
}

function itemAt(doc: Y.Doc, id: Y.ID): Y.Item | null {
  try {
    const struct = Y.getItem(doc.store, id) as unknown;
    return struct instanceof Y.Item ? struct : null;
  } catch {
    return null;
  }
}

/** Whether `copy` is still alive here with its text. */
function alive(doc: Y.Doc, copy: { id: Y.ID; text: string }): boolean {
  const item = itemAt(doc, copy.id);
  return !!item && !item.deleted && item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement && blockText(item.content.type, new Set()) === copy.text;
}

type Keep = (text: string, id?: Y.ID) => boolean;

/**
 * Both devices moved the same item (each Tabbed it): each made its own copy, and both copies can be
 * lost at once. A lost block of this device stays lost only when it is a copy of an original
 * (by Yjs id, see OwnMemory) that the other device deleted on purpose in this window, its text is
 * the original's, and the other device's alive copies of that text are at least as many as the
 * originals of that text it deleted: its copy is the item now. Anything less certain comes back (a
 * visible duplicate beats a loss). When both copies were lost, both devices bring the item back;
 * `contested` counts those per text, and `contest` removes one of the two afterwards. (A lost
 * remote copy can't be read here: it landed in an element this device had deleted, and Yjs keeps
 * only a stub of it.)
 */
function keeper(window: Window, doc: Y.Doc, contested: Map<string, number>): Keep {
  const origins = ownMemory.get(doc)?.origins;
  return (text, id) => {
    if (!text || !id) return true;
    const chain = [idKey(id), ...(origins?.get(idKey(id)) ?? [])];
    const original = chain.find((key) => window.named.has(key));
    if (!original || window.named.get(original) !== text) return true;
    const originals = [...window.named.values()].filter((other) => other === text).length;
    const theirs = window.copies.filter((copy) => !copy.fresh && copy.text === text && alive(doc, copy)).length;
    if (theirs >= originals) return false;
    if (theirs === 0) contested.set(text, (contested.get(text) ?? 0) + 1);
    return true;
  };
}

/** `json` without the text blocks `keep` refuses; containers left empty go too. */
function prune(json: Record<string, unknown>, keep: Keep): Record<string, unknown> | null {
  const content = json.content as Array<Record<string, unknown>> | undefined;
  if (!content || content.length === 0) return json;
  if (content.every((child) => child.type === "text")) return keep(content.map((child) => child.text as string).join(""), jsonIds.get(json)) ? json : null;
  const kept = content.map((child) => prune(child, keep)).filter((child): child is Record<string, unknown> => child !== null);
  if (kept.length === 0) return null;
  return { ...json, content: kept };
}

/** What this device lost in transaction `tr` as a side effect of `update`; notes the update in `window`. */
function collectLost(doc: Y.Doc, tr: Y.Transaction, update: Uint8Array, window: Window, had: Map<number, number>): Rescue[] {
  const explicit = explicitDeletes(update);
  const gone = new Set<Y.Item>();
  Y.iterateDeletedStructs(tr, tr.deleteSet, (struct) => {
    if (struct instanceof Y.Item) gone.add(struct);
  });
  noteUpdate(window, doc, update, explicit, gone, had);
  // Typing merges into one item per run, so the other device may have seen (and named) only the
  // start of one: a run of characters is judged character by character (#qbhjkdc5).
  const namedAt = (item: Y.Item, offset: number) => named(explicit, Y.createID(item.id.client, item.id.clock + offset));
  const wholeNamed = (item: Y.Item) => {
    for (let offset = 0; offset < item.length; offset += 1) if (!namedAt(item, offset)) return false;
    return true;
  };
  const collateral = (item: Y.Item) =>
    item.id.client === doc.clientID && gone.has(item) && (item.content instanceof Y.ContentString ? !wholeNamed(item) : !named(explicit, item.id));
  const rescues: Rescue[] = [];
  const texts = new Set<Y.XmlText>();
  for (const item of gone) {
    if (!collateral(item) || item.parentSub !== null) continue;
    const parentItem = (item.parent as Y.AbstractType<unknown>)._item;
    // Inside an element of its own that is itself lost: that element carries it.
    if (parentItem && collateral(parentItem)) continue;
    if (item.content instanceof Y.ContentString) {
      texts.add(item.parent as Y.XmlText);
    } else if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement) {
      const anchor = anchorOf(item);
      if (!anchor) continue;
      const json = elementJson(item.content.type, gone);
      const within = deletedAround(item);
      rescues.push({ kind: "block", json, text: jsonText(json), anchor, ...(within.length > 0 ? { within } : {}) });
    } else if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) {
      const anchor = anchorOf(item);
      const text = textJson(item.content.type, gone).map((node) => (node as { text: string }).text).join("");
      if (anchor && text) rescues.push({ kind: "block", json: { type: "paragraph", content: [{ type: "text", text }] }, text, anchor });
    }
  }
  // Typed text: each run of own lost characters, with the block's text as the other device knew it
  // (what it deleted on purpose) and where in it the run was.
  for (const text of texts) {
    let known = "";
    let run: { text: string; offset: number; first: Y.Item } | null = null;
    const flush = () => {
      if (run && run.text) {
        const anchor = anchorOf(run.first);
        if (anchor) rescues.push({ kind: "text", text: run.text, known: "", offset: run.offset, anchor });
      }
      run = null;
    };
    const before = rescues.length;
    for (let n = (text as unknown as { _start: Y.Item | null })._start; n; n = n.right) {
      if (!gone.has(n) || !(n.content instanceof Y.ContentString)) continue;
      const str = (n.content as unknown as { str: string }).str;
      const own = n.id.client === doc.clientID;
      for (let offset = 0; offset < str.length; offset += 1) {
        if (own && !namedAt(n, offset)) {
          if (!run) run = { text: "", offset: known.length, first: n };
          run.text += str[offset];
        } else {
          flush();
          known += str[offset];
        }
      }
    }
    flush();
    for (const rescue of rescues.slice(before)) if (rescue.kind === "text") rescue.known = known;
  }
  return rescues;
}

/**
 * What y-prosemirror deleted because it couldn't build it. A merge of two devices' structure
 * changes can leave an element the schema refuses (a list item whose paragraph went with a move);
 * the binding then deletes the whole element, with whatever any device put in it, in its own
 * transaction while it shows the remote update. The other devices see an ordinary delete, so only
 * this device can bring the words back, its own and the others'.
 */
function collectRepaired(tr: Y.Transaction): Rescue[] {
  const gone = new Set<Y.Item>();
  Y.iterateDeletedStructs(tr, tr.deleteSet, (struct) => {
    if (struct instanceof Y.Item) gone.add(struct);
  });
  const rescues: Rescue[] = [];
  for (const item of gone) {
    if (item.parentSub !== null || !(item.content instanceof Y.ContentType)) continue;
    const parentItem = (item.parent as Y.AbstractType<unknown>)._item;
    if (parentItem && gone.has(parentItem)) continue;
    const anchor = anchorOf(item);
    if (!anchor) continue;
    const type = item.content.type;
    if (type instanceof Y.XmlElement) {
      const json = elementJson(type, gone);
      const text = jsonText(json);
      if (text) rescues.push({ kind: "block", json, text, anchor, repair: true });
    } else if (type instanceof Y.XmlText) {
      const text = textJson(type, gone).map((node) => (node as { text: string }).text).join("");
      if (text) rescues.push({ kind: "block", json: { type: "paragraph", content: [{ type: "text", text }] }, text, anchor, repair: true });
    }
  }
  return rescues;
}

/** Where `type`'s content starts in the editor, and its node (the page itself for the root). */
function located(view: EditorView, type: YParent): { start: number; node: PMNode } | null {
  if (type instanceof Y.XmlFragment && !(type instanceof Y.XmlElement)) return { start: 0, node: view.state.doc };
  const binding = ySyncPluginKey.getState(view.state)?.binding as { mapping: Map<unknown, PMNode> } | undefined;
  const target = binding?.mapping.get(type);
  if (!target) return null;
  let found: { start: number; node: PMNode } | null = null;
  view.state.doc.descendants((node, pos) => {
    if (found) return false;
    if (node === target) {
      found = { start: pos + 1, node };
      return false;
    }
    return true;
  });
  return found;
}

function childPos(parent: { start: number; node: PMNode }, index: number): number {
  let pos = parent.start;
  for (let i = 0; i < Math.min(index, parent.node.childCount); i += 1) pos += parent.node.child(i).nodeSize;
  return pos;
}

/**
 * Whether every node of `content` is valid for the schema all the way down. A pruned block can
 * leave a list item without its paragraph: the editor that puts it in doesn't mind, but another
 * device can't build it from the Y doc and deletes it there, so the words would be lost again.
 */
function valid(content: Fragment): boolean {
  try {
    content.forEach((child) => child.check());
    return true;
  } catch {
    return false;
  }
}

/**
 * `node` as content that fits at `index` of `parent`: as is, in the kinds of element it was in
 * (`within`, innermost first: a list item in its list), unwrapped, or wrapped.
 */
function fitting(parent: PMNode, index: number, node: PMNode, within: string[] = []): Fragment | null {
  const at = Math.min(index, parent.childCount);
  if (valid(Fragment.from(node)) && parent.canReplace(at, at, Fragment.from(node))) return Fragment.from(node);
  let around: PMNode = node;
  for (const name of within) {
    const type = node.type.schema.nodes[name];
    if (!type) break;
    let made: PMNode;
    try {
      made = type.create(null, around);
    } catch {
      break;
    }
    around = made;
    const fragment = Fragment.from(around);
    if (valid(fragment) && parent.canReplace(at, at, fragment)) return fragment;
  }
  let candidate: Fragment = Fragment.from(node);
  // Each list level is two nodes (list, item), and a lost block can be several levels deep.
  for (let depth = 0; depth < 8; depth += 1) {
    if (valid(candidate) && parent.canReplace(at, at, candidate)) return candidate;
    // Unwrap one level: a lost nested list goes in as its items.
    let inner = Fragment.empty;
    candidate.forEach((child) => { inner = inner.append(child.content); });
    if (inner.size === 0) break;
    candidate = inner;
  }
  const wrapping = parent.contentMatchAt(at).findWrapping(node.type);
  if (wrapping) {
    let wrapped: PMNode = node;
    for (let i = wrapping.length - 1; i >= 0; i -= 1) {
      const made = wrapping[i]!.createAndFill(null, wrapped);
      if (!made) return null;
      wrapped = made;
    }
    if (valid(Fragment.from(wrapped)) && parent.canReplace(at, at, Fragment.from(wrapped))) return Fragment.from(wrapped);
  }
  return null;
}

/** Every position of `known` inside a textblock, as (block start, char index). */
function occurrences(doc: PMNode, known: string): Array<{ block: PMNode; pos: number; index: number }> {
  const found: Array<{ block: PMNode; pos: number; index: number }> = [];
  if (!known) return found;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const text = node.textContent;
    for (let i = text.indexOf(known); i >= 0; i = text.indexOf(known, i + 1)) found.push({ block: node, pos, index: i });
    return false;
  });
  return found;
}

/** The document position of character `index` of a textblock's textContent. */
function charPos(block: PMNode, blockPos: number, index: number): number {
  let pos = blockPos + 1;
  let left = index;
  for (let i = 0; i < block.childCount; i += 1) {
    const child = block.child(i);
    const length = child.isText ? child.text!.length : child.textContent.length;
    if (left <= length && child.isText) return pos + left;
    left -= length;
    pos += child.nodeSize;
  }
  return pos;
}

/** The note that starts words kept at the end of the page, so the person sees where they came
 * from. It is part of the page, so it is in the page's language (Russian if it has Cyrillic),
 * not the app's. */
export const END_NOTE = { en: "(kept from a live edit)", ru: "(восстановлено при совместной правке)" } as const;

function endNote(doc: PMNode, text: string): string {
  const cyrillic = /\p{Script=Cyrillic}/u;
  return cyrillic.test(text) || cyrillic.test(doc.textContent) ? END_NOTE.ru : END_NOTE.en;
}

function dispatch(view: EditorView, build: (tr: import("@tiptap/pm/state").Transaction) => boolean): boolean {
  const tr = view.state.tr;
  if (!build(tr)) return false;
  tr.setMeta("addToHistory", false);
  view.dispatch(tr);
  return true;
}

/** Put each rescue back in the editor (which writes it to the Y doc as this device's edit). */
export function placeLost(view: EditorView, rescues: Rescue[], keep: Keep = () => true): RescueReport[] {
  const schema = view.state.schema;
  const reports: RescueReport[] = [];
  for (const found of rescues) {
    let rescue = found;
    if (rescue.kind === "block") {
      const json = prune(rescue.json, keep);
      if (!json) continue;
      rescue = { ...rescue, json, text: jsonText(json) };
    }
    if (rescue.kind === "text") {
      const spots = occurrences(view.state.doc, rescue.known);
      if (spots.length === 1) {
        const spot = spots[0]!;
        dispatch(view, (tr) => {
          tr.insertText(rescue.text, charPos(spot.block, spot.pos, spot.index + rescue.offset));
          return true;
        });
        reports.push({ rescue, placed: "copy" });
        continue;
      }
    }
    let node: PMNode | null = null;
    try {
      node = rescue.kind === "block" ? schema.nodeFromJSON(rescue.json) : schema.node("paragraph", null, schema.text(rescue.text));
    } catch {
      node = null;
    }
    const text = rescue.text;
    const parent = located(view, rescue.anchor.parent);
    const index = parent ? indexOf(rescue.anchor) : null;
    const content = node && parent && index !== null ? fitting(parent.node, index, node, rescue.kind === "block" ? rescue.within : undefined) : null;
    if (parent && index !== null && content && dispatch(view, (tr) => {
      tr.insert(childPos(parent, index), content);
      return true;
    })) {
      reports.push({ rescue, placed: "place" });
      continue;
    }
    // Last resort: the words as a paragraph at the end of the page, with a note saying why.
    if (text && dispatch(view, (tr) => {
      tr.insert(tr.doc.content.size, schema.node("paragraph", null, schema.text(`${endNote(tr.doc, text)} ${text}`)));
      return true;
    })) {
      reports.push({ rescue, placed: "end" });
      continue;
    }
    reports.push({ rescue, placed: "lost" });
  }
  return reports;
}

/** How long remote updates must be quiet before what they took is put back. */
export const RESCUE_QUIET_MS = 1000;
/** ...but never longer than this after the first loss. */
export const RESCUE_MAX_WAIT_MS = 4000;

export interface Rescuer {
  /** Apply a remote update; what of this device's own it deletes as a side effect is put back once
   * the remote updates are quiet. */
  apply(update: Uint8Array): void;
  /** Put back what is waiting now (tests; the timer otherwise). */
  flush(): RescueReport[];
  dispose(): void;
}

/**
 * The rescue for one live doc and its editor. Create it with the doc, before any local edit (it
 * remembers this device's own deletes). `quietMs: null`: no timer, `flush` only (tests).
 */
export function createRescuer(doc: Y.Doc, view: () => EditorView | null, options: { origin: unknown; quietMs?: number | null; maxWaitMs?: number }): Rescuer {
  watchOwnDeletes(doc);
  const quietMs = options.quietMs === undefined ? RESCUE_QUIET_MS : options.quietMs;
  const maxWaitMs = options.maxWaitMs ?? RESCUE_MAX_WAIT_MS;
  let window: Window = emptyWindow();
  let lost: Rescue[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstLoss = 0;
  let disposed = false;
  /** Blocks this device brought back whose other copy was lost too: if the other device brings its
   * own back as well, the device with the higher client id removes its one (only ever its own). */
  let contested: Array<{ id: Y.ID; text: string; until: number }> = [];

  const log = (message: string) => console.warn(`[live] #7igefiqq: ${message}`);

  const flush = (): RescueReport[] => {
    if (timer) clearTimeout(timer);
    timer = null;
    const waiting = lost;
    const both = new Map<string, number>();
    const keep = keeper(window, doc, both);
    lost = [];
    window = emptyWindow();
    const target = disposed ? null : view();
    if (waiting.length === 0 || !target) return [];
    const from = Y.getState(doc.store, doc.clientID);
    const reports = placeLost(target, waiting, keep);
    for (const report of reports) {
      const why = report.rescue.kind === "block" && report.rescue.repair ? "this editor couldn't show after a concurrent edit" : "another device's edit deleted";
      log(`kept ${JSON.stringify(report.rescue.text)} that ${why} (${report.placed})`);
    }
    const until = Date.now() + 15_000;
    for (let clock = from; clock < Y.getState(doc.store, doc.clientID); clock += 1) {
      const item = itemAt(doc, Y.createID(doc.clientID, clock));
      if (!item || item.id.clock !== clock || item.deleted || !(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlElement)) continue;
      const text = blockText(item.content.type, new Set());
      const left = text ? both.get(text) ?? 0 : 0;
      if (!text || left === 0) continue;
      both.set(text, left - 1);
      contested.push({ id: item.id, text, until });
    }
    return reports;
  };

  /** The other device brought back its copy of a block this device brought back too. */
  const contest = (arrived: Window["copies"]) => {
    const now = Date.now();
    contested = contested.filter((entry) => entry.until > now && !itemAt(doc, entry.id)?.deleted);
    const target = disposed ? null : view();
    if (!target || contested.length === 0) return;
    // Their rescue is a new block that replaced nothing alive here; each one answers one of ours.
    const theirs = arrived.filter((copy) => copy.rescue && copy.id.client < doc.clientID);
    for (const entry of [...contested]) {
      const match = theirs.findIndex((copy) => copy.text === entry.text);
      if (match < 0) continue;
      // Used up: one of theirs never removes two of ours. A limiting guard: in every case we could
      // build, both devices bring back the same number, so no test fails without it; it is kept so
      // that removing stays on the safe side if they ever don't.
      theirs.splice(match, 1);
      contested = contested.filter((other) => other !== entry);
      const item = itemAt(doc, entry.id);
      if (!item || item.deleted || !(item.content instanceof Y.ContentType)) continue;
      if (removeBlock(target, item.content.type as Y.XmlElement)) log(`removed ${JSON.stringify(entry.text)} again: the other device brought back the same item`);
    }
  };

  const schedule = () => {
    if (quietMs === null) return;
    if (timer) clearTimeout(timer);
    if (lost.length === 0) {
      // Nothing waits: keep the window's notes only as long as a loss could still use them.
      timer = setTimeout(() => { timer = null; if (lost.length === 0) window = emptyWindow(); }, quietMs);
      return;
    }
    const left = Math.max(0, firstLoss + maxWaitMs - Date.now());
    timer = setTimeout(() => { flush(); }, Math.min(quietMs, left));
  };

  return {
    apply(update) {
      const before = window.copies.length;
      const had = Y.decodeStateVector(Y.encodeStateVector(doc));
      const listener = (tr: Y.Transaction) => {
        // This editor's binding, while showing the update, removed what it couldn't build.
        if (tr.local && tr.origin === ySyncPluginKey) {
          const found = collectRepaired(tr);
          if (found.length > 0 && lost.length === 0) firstLoss = Date.now();
          lost = lost.concat(found);
          return;
        }
        if (tr.origin !== options.origin || tr.local) return;
        try {
          const found = collectLost(doc, tr, update, window, had);
          if (found.length > 0 && lost.length === 0) firstLoss = Date.now();
          lost = lost.concat(found);
        } catch (error) {
          console.warn("[live] #7igefiqq: could not read what the update deleted", error);
        }
      };
      doc.on("afterTransaction", listener);
      try {
        Y.applyUpdate(doc, update, options.origin);
      } finally {
        doc.off("afterTransaction", listener);
      }
      if (contested.length > 0) contest(window.copies.slice(before));
      schedule();
    },
    flush,
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      lost = [];
      contested = [];
    },
  };
}

/** Remove the editor's node for `type`: its list item when it is the item's only block. */
function removeBlock(view: EditorView, type: Y.XmlElement): boolean {
  const binding = ySyncPluginKey.getState(view.state)?.binding as { mapping: Map<unknown, PMNode> } | undefined;
  const target = binding?.mapping.get(type);
  if (!target) return false;
  let at = -1;
  view.state.doc.descendants((node, pos) => {
    if (at >= 0) return false;
    if (node === target) at = pos;
    return at < 0;
  });
  if (at < 0) return false;
  const $at = view.state.doc.resolve(at);
  const whole = $at.parent.type.name === "listItem" && $at.parent.childCount === 1 && $at.depth > 0;
  const from = whole ? $at.before() : at;
  const to = whole ? $at.after() : at + target.nodeSize;
  return dispatch(view, (tr) => {
    tr.deleteRange(from, to);
    return true;
  });
}
