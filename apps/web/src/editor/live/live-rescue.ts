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
  | { kind: "block"; json: Record<string, unknown>; text: string; anchor: Anchor };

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
  return { type: type.nodeName, ...(Object.keys(attrs).length > 0 ? { attrs } : {}), ...(content.length > 0 ? { content } : {}) };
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

/** Text blocks this device deleted itself, by Yjs id: their text is GC'd once the edit ends. */
const ownDeletes = new WeakMap<Y.Doc, Map<string, string>>();
const OWN_DELETES_KEPT = 4000;
const idKey = (client: number, clock: number) => `${client}:${clock}`;

/**
 * Remember the text of the blocks this device deletes (a Tab deletes the item it moves), so a
 * remote update that deletes the same original can be recognised later. Call once per doc,
 * before any local edit.
 */
export function watchOwnDeletes(doc: Y.Doc): void {
  if (ownDeletes.has(doc)) return;
  const seen = new Map<string, string>();
  ownDeletes.set(doc, seen);
  doc.on("afterTransaction", (tr: Y.Transaction) => {
    if (!tr.local) return;
    const gone = new Set<Y.Item>();
    Y.iterateDeletedStructs(tr, tr.deleteSet, (struct) => {
      if (struct instanceof Y.Item) gone.add(struct);
    });
    for (const item of gone) {
      if (!(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlElement)) continue;
      const text = blockText(item.content.type, gone);
      if (!text) continue;
      seen.set(idKey(item.id.client, item.id.clock), text);
      if (seen.size > OWN_DELETES_KEPT) seen.delete(seen.keys().next().value!);
    }
  });
}

/** What the remote updates of one quiet window said: what they moved away (by text), and the
 * text blocks they made that were alive when they came (their copies). */
interface Window {
  movedAway: Set<string>;
  copies: Array<{ id: Y.ID; text: string }>;
}

const emptyWindow = (): Window => ({ movedAway: new Set(), copies: [] });

/** Note what `update` deleted on purpose (by text) and which structs it made. */
function noteUpdate(window: Window, doc: Y.Doc, update: Uint8Array, explicit: Map<number, DeleteRange[]>, gone: Set<Y.Item>): void {
  for (const item of gone) {
    if (!named(explicit, item.id) || !(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlElement)) continue;
    const text = blockText(item.content.type, gone);
    if (text) window.movedAway.add(text);
  }
  // Originals this device had already deleted itself (its own move of the same item).
  const remembered = ownDeletes.get(doc);
  if (remembered) {
    for (const [client, ranges] of explicit) {
      for (const range of ranges) {
        for (let clock = range.clock; clock < range.clock + Math.min(range.len, 10_000); clock += 1) {
          const text = remembered.get(idKey(client, clock));
          if (text) window.movedAway.add(text);
        }
      }
    }
  }
  const structs = Y.decodeUpdate(update).structs as unknown as Array<{ id: Y.ID; length: number }>;
  for (const struct of structs) {
    if (struct.id.client === doc.clientID) continue;
    for (let clock = struct.id.clock; clock < struct.id.clock + Math.min(struct.length, 10_000); clock += 1) {
      const item = itemAt(doc, Y.createID(struct.id.client, clock));
      if (!item || item.id.clock !== clock || !(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlElement)) continue;
      // A copy that landed in what this device had already deleted is a GC stub: nothing to read,
      // and it can't be alive.
      if (item.deleted) continue;
      const text = blockText(item.content.type, gone);
      if (text) window.copies.push({ id: item.id, text });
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

/**
 * Both devices moved the same item (each Tabbed it): each made its own copy, and both copies can be
 * lost at once. When the other device deleted a block with the same text on purpose in this window
 * (its original) and one of its copies of that text is alive here, this device's lost copy stays
 * lost: the other's is the item now. Otherwise it comes back; if the other device brought its own
 * back too, `contest` removes one of the two afterwards. (A lost remote copy can't be read here:
 * it landed in an element this device had deleted, and Yjs keeps only a stub of it.)
 */
function keeper(window: Window, doc: Y.Doc): (text: string) => boolean {
  return (text: string) => {
    if (!text || !window.movedAway.has(text)) return true;
    return !window.copies.some((copy) => {
      const item = itemAt(doc, copy.id);
      return item && !item.deleted && item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlElement && blockText(item.content.type, new Set()) === text;
    });
  };
}

/** `json` without the text blocks `keep` refuses; containers left empty go too. */
function prune(json: Record<string, unknown>, keep: (text: string) => boolean): Record<string, unknown> | null {
  const content = json.content as Array<Record<string, unknown>> | undefined;
  if (!content || content.length === 0) return json;
  if (content.every((child) => child.type === "text")) return keep(content.map((child) => child.text as string).join("")) ? json : null;
  const kept = content.map((child) => prune(child, keep)).filter((child): child is Record<string, unknown> => child !== null);
  if (kept.length === 0) return null;
  return { ...json, content: kept };
}

/** What this device lost in transaction `tr` as a side effect of `update`; notes the update in `window`. */
function collectLost(doc: Y.Doc, tr: Y.Transaction, update: Uint8Array, window: Window): Rescue[] {
  const explicit = explicitDeletes(update);
  const gone = new Set<Y.Item>();
  Y.iterateDeletedStructs(tr, tr.deleteSet, (struct) => {
    if (struct instanceof Y.Item) gone.add(struct);
  });
  noteUpdate(window, doc, update, explicit, gone);
  const collateral = (item: Y.Item) => item.id.client === doc.clientID && gone.has(item) && !named(explicit, item.id);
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
      rescues.push({ kind: "block", json, text: jsonText(json), anchor });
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
      if (collateral(n)) {
        if (!run) run = { text: "", offset: known.length, first: n };
        run.text += str;
      } else {
        flush();
        known += str;
      }
    }
    flush();
    for (const rescue of rescues.slice(before)) if (rescue.kind === "text") rescue.known = known;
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

/** `node` as content that fits at `index` of `parent`: as is, unwrapped, or wrapped. */
function fitting(parent: PMNode, index: number, node: PMNode): Fragment | null {
  const at = Math.min(index, parent.childCount);
  let candidate: Fragment = Fragment.from(node);
  for (let depth = 0; depth < 3; depth += 1) {
    if (parent.canReplace(at, at, candidate)) return candidate;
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
    if (parent.canReplace(at, at, Fragment.from(wrapped))) return Fragment.from(wrapped);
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

function dispatch(view: EditorView, build: (tr: import("@tiptap/pm/state").Transaction) => boolean): boolean {
  const tr = view.state.tr;
  if (!build(tr)) return false;
  tr.setMeta("addToHistory", false);
  view.dispatch(tr);
  return true;
}

/** Put each rescue back in the editor (which writes it to the Y doc as this device's edit). */
export function placeLost(view: EditorView, rescues: Rescue[], keep: (text: string) => boolean = () => true): RescueReport[] {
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
    const content = node && parent && index !== null ? fitting(parent.node, index, node) : null;
    if (parent && index !== null && content && dispatch(view, (tr) => {
      tr.insert(childPos(parent, index), content);
      return true;
    })) {
      reports.push({ rescue, placed: "place" });
      continue;
    }
    // Last resort: the words as a paragraph at the end of the page.
    if (text && dispatch(view, (tr) => {
      tr.insert(tr.doc.content.size, schema.node("paragraph", null, schema.text(text)));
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
  /** Blocks this device brought back that the other device had moved too: if its own comes back
   * as well, the device with the higher client id removes its one (only ever its own). */
  let contested: Array<{ id: Y.ID; text: string; until: number }> = [];

  const log = (message: string) => console.warn(`[live] #7igefiqq: ${message}`);

  const flush = (): RescueReport[] => {
    if (timer) clearTimeout(timer);
    timer = null;
    const waiting = lost;
    const movedAway = window.movedAway;
    const keep = keeper(window, doc);
    lost = [];
    window = emptyWindow();
    const target = disposed ? null : view();
    if (waiting.length === 0 || !target) return [];
    const from = Y.getState(doc.store, doc.clientID);
    const reports = placeLost(target, waiting, keep);
    for (const report of reports) log(`kept ${JSON.stringify(report.rescue.text)} that another device's edit deleted (${report.placed})`);
    const until = Date.now() + 15_000;
    for (let clock = from; clock < Y.getState(doc.store, doc.clientID); clock += 1) {
      const item = itemAt(doc, Y.createID(doc.clientID, clock));
      if (!item || item.id.clock !== clock || item.deleted || !(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlElement)) continue;
      const text = blockText(item.content.type, new Set());
      if (text && movedAway.has(text)) contested.push({ id: item.id, text, until });
    }
    return reports;
  };

  /** The other device brought back its copy of a block this device brought back too. */
  const contest = (arrived: Window["copies"]) => {
    const now = Date.now();
    contested = contested.filter((entry) => entry.until > now && !itemAt(doc, entry.id)?.deleted);
    const target = disposed ? null : view();
    if (!target || contested.length === 0) return;
    for (const entry of [...contested]) {
      const theirs = arrived.find((copy) => copy.text === entry.text && copy.id.client < doc.clientID);
      if (!theirs) continue;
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
      const listener = (tr: Y.Transaction) => {
        if (tr.origin !== options.origin || tr.local) return;
        try {
          const found = collectLost(doc, tr, update, window);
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
