/**
 * L-E2: the renderer live binding over a bridge double. No socket and no key
 * in this process: only base64 Yjs/awareness bytes cross the double.
 */
import type { Editor } from "@tiptap/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc, yDocToProsemirrorJSON } from "y-prosemirror";
import { parseFrontmatter } from "@gumply/core";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { ShortcutHistory } from "../src/editor/shortcut-history.js";
import { Autosave } from "../src/editor/autosave.js";
import { createLiveExtension, LIVE_OPEN_WAIT_MS, LIVE_WAIT_MS, RETRY_BACKOFF_MS, RETRY_MAX_ATTEMPTS, liveUndo, type LiveBridge, type LiveEvent } from "../src/editor/live/live-extension.js";
import { TextSelection } from "@tiptap/pm/state";
import { deviceColor } from "../src/editor/live/live-presence-core.js";
import { RESCUE_MAX_WAIT_MS } from "../src/editor/live/live-rescue.js";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const unb64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

/** One relay for every client; holds delivery to model an offline spell. */
class Hub {
  doc = new Y.Doc();
  clients = new Map<string, (event: LiveEvent) => void>();
  roles = new Map<string, "seed" | "bind">();
  names = new Map<string, string>();
  manualJoin = false;
  hold = false;
  queued: Array<{ except: string; update: string }> = [];
  private nextId = 0;

  client(name = "Laptop"): LiveBridge {
    const id = `c${(this.nextId += 1)}`;
    this.names.set(id, name);
    return {
      open: async () => {
        const role = this.doc.store.clients.size > 0 ? "bind" : "seed";
        this.roles.set(id, role);
        return { sessionId: id, role };
      },
      update: (_path, update) => {
        Y.applyUpdate(this.doc, unb64(update), "hub");
        if (this.hold) this.queued.push({ except: id, update });
        else this.broadcast(id, { event: "update", update });
      },
      awareness: (_path, awareness) => {
        for (const [other, listener] of this.clients) if (other !== id) listener({ event: "awareness", awareness, deviceName: this.names.get(id) });
      },
      close: (_pathOrSession) => { this.clients.delete(id); },
      // The real bridge subscribes by path before `open` (session id unknown yet); the double
      // keys the listener by its own client id, so a pre-open `subscribe("", path, …)` works.
      subscribe: (_sessionId, _path, listener) => {
        this.clients.set(id, listener);
        if (!this.manualJoin) setTimeout(() => this.join(id), 0);
        return () => this.clients.delete(id);
      },
    };
  }

  private join(id: string) {
    const listener = this.clients.get(id);
    if (!listener) return;
    if (this.roles.get(id) === "bind") listener({ event: "reset", update: b64(Y.encodeStateAsUpdate(this.doc)) });
    listener({ event: "joined" });
  }

  joinAll() {
    for (const id of this.clients.keys()) this.join(id);
  }

  broadcast(except: string, event: LiveEvent) {
    for (const [id, listener] of this.clients) if (id !== except) listener(event);
  }

  /** A raw peer update that changes text without touching blockSource attrs. */
  remoteInsert(text: string) {
    const frag = this.doc.getXmlFragment("prosemirror");
    const paragraph = frag.get(0) as Y.XmlElement;
    const node = paragraph.get(0) as Y.XmlText;
    this.doc.transact(() => { node.insert(node.length, text); }, "peer");
    const update = b64(Y.encodeStateAsUpdate(this.doc));
    for (const listener of this.clients.values()) listener({ event: "update", update });
  }

  /** A main-driven reset that replaces every client's local state. */
  reset(text: string) {
    const temp = makeEditor(text);
    const ydoc = prosemirrorToYDoc(temp.state.doc, "prosemirror");
    const update = b64(Y.encodeStateAsUpdate(ydoc));
    ydoc.destroy();
    temp.destroy();
    this.doc = new Y.Doc();
    Y.applyUpdate(this.doc, unb64(update), "reset");
    for (const listener of this.clients.values()) listener({ event: "reset", update });
  }

  release() {
    this.hold = false;
    for (const { except, update } of this.queued) this.broadcast(except, { event: "update", update });
    this.queued = [];
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
/** #c3282vb6: wait on the state a step needs, not on time (a loaded run hops timers late). */
const until = (what: string, ready: () => boolean) =>
  vi.waitFor(() => { if (!ready()) throw new Error(`still waiting for: ${what}`); }, { timeout: 4_000, interval: 5 });
const hasJoined = (live: { states: Array<{ joined: boolean }> }) => live.states.some((state) => state.joined);
const hasOpened = (live: { states: Array<{ sessionId: string | null }> }) => live.states.some((state) => state.sessionId !== null);

function liveEditor(content: string, hub: Hub, name = "Laptop", options: { kind?: string; enabled?: boolean; announceName?: string; onOutsideAccounted?: (version: string, fileText?: string) => void } = {}) {
  const states: Array<{ sessionId: string | null; joined: boolean }> = [];
  const editor = makeEditor(content, [
    createLiveExtension({
      pageId: "page",
      path: "page.md",
      kind: options.kind ?? "page",
      enabled: options.enabled ?? true,
      bridge: hub.client(options.announceName ?? name),
      ...(options.announceName === undefined ? { user: { name } } : {}),
      onState: (state) => states.push(state),
      ...(options.onOutsideAccounted ? { onOutsideAccounted: options.onOutsideAccounted } : {}),
    }),
    ShortcutHistory,
  ]);
  return { editor, states };
}

beforeEach(() => setupDom());
afterEach(() => { vi.useRealTimers(); });

describe("L-E2 live binding", () => {
  it("concurrent edits on two editors converge and serialize byte-identically", async () => {
    const hub = new Hub();
    hub.hold = true;
    const a = liveEditor("base\n", hub, "Laptop A");
    const b = liveEditor("base\n", hub, "Laptop B");
    await until("B joined", () => hasJoined(b));
    expect(a.states.some((state) => state.joined)).toBe(true);
    expect(b.states.some((state) => state.joined)).toBe(true);

    a.editor.view.dispatch(a.editor.state.tr.insertText("A", a.editor.state.doc.content.size - 1));
    b.editor.view.dispatch(b.editor.state.tr.insertText("B", b.editor.state.doc.content.size - 1));
    hub.release();
    await settle();

    const left = readMarkdown(a.editor);
    const right = readMarkdown(b.editor);
    expect(left).toBe(right);
    expect(left).toContain("A");
    expect(left).toContain("B");
    a.editor.destroy();
    b.editor.destroy();
  });

  it("flushes edits made before joined so a later peer gets them", async () => {
    const hub = new Hub();
    hub.manualJoin = true;
    const a = liveEditor("base\n", hub, "Laptop A");
    // Typed after the open, before the room said joined.
    await until("A's open", () => hasOpened(a));
    a.editor.view.dispatch(a.editor.state.tr.insertText("EARLY", a.editor.state.doc.content.size - 1));
    hub.joinAll();
    expect(hasJoined(a)).toBe(true);
    a.editor.view.dispatch(a.editor.state.tr.insertText("LATE", a.editor.state.doc.content.size - 1));

    hub.manualJoin = false;
    const b = liveEditor("base\n", hub, "Laptop B");
    await until("A's edits on B", () => readMarkdown(b.editor).includes("EARLY") && readMarkdown(b.editor).includes("LATE"));
    const text = readMarkdown(b.editor);
    expect(text).toContain("EARLY");
    expect(text).toContain("LATE");
    a.editor.destroy();
    b.editor.destroy();
  });

  // #4qkzg8zp: no longer locked while it waits; with nothing typed meanwhile, the room's text replaces the file's.
  it("a bind-role editor can be typed in until reset, then shows the server state", async () => {
    const hub = new Hub();
    hub.manualJoin = true;
    const a = liveEditor("server state\n", hub, "Laptop A");
    await until("A's open", () => hasOpened(a));
    hub.joinAll();
    expect(hasJoined(a)).toBe(true);

    const b = liveEditor("local file\n", hub, "Laptop B");
    await until("B's open", () => hasOpened(b));
    expect(b.editor.isEditable).toBe(true);
    ;(hub as unknown as { joinAll(): void }).joinAll();
    // joinAll delivers at once; a quiet stretch before the negative below.
    await settle();
    expect(b.editor.isEditable).toBe(true);
    expect(readMarkdown(b.editor)).toContain("server state");
    expect(readMarkdown(b.editor)).not.toContain("local file");
    a.editor.destroy();
    b.editor.destroy();
  });

  it("cursors appear with the device name from main's awareness metadata", async () => {
    const hub = new Hub();
    const a = liveEditor("one\n", hub, "Laptop A", { announceName: "Laptop A" });
    const b = liveEditor("one\n", hub, "Laptop B", { announceName: "Laptop B" });
    await until("B joined", () => hasJoined(b));
    Object.defineProperty(b.editor.view, "hasFocus", { configurable: true, value: () => true });
    b.editor.commands.selectAll();
    await settle();
    const cursors = a.editor.view.dom.querySelectorAll(".ProseMirror-yjs-cursor");
    expect(cursors.length).toBeGreaterThan(0);
    expect(a.editor.view.dom.textContent).toContain("Laptop B");
    a.editor.destroy();
    b.editor.destroy();
  });

  it("a non-page file never starts a session", async () => {
    const hub = new Hub();
    const opened = vi.fn();
    const spy = hub.client();
    spy.open = async () => { opened(); return { sessionId: "x", role: "seed" }; };
    const editor = makeEditor("canvas", [
      createLiveExtension({ pageId: "Map.canvas", path: "Map.canvas", kind: "whiteboard", bridge: spy }),
    ]);
    await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(editor.state.doc.textContent.length).toBeGreaterThan(0);
    editor.destroy();
  });

  it("a remote update to the composing block defers its source clear until composition ends", async () => {
    const hub = new Hub();
    const a = liveEditor("First __bold__ block.\n\nSecond block.", hub, "Laptop A");
    // #c3282vb6: B joining after the insert rightly clears the stale source in the room; the
    // composition starts once both are in.
    const b = liveEditor("First __bold__ block.\n\nSecond block.", hub, "Laptop B");
    await until("B joined", () => hasJoined(b));

    Object.defineProperty(a.editor.view, "composing", { configurable: true, get: () => true });
    hub.remoteInsert("x");
    // A quiet stretch before the negative: a late clear must still be seen.
    await settle();

    expect(a.editor.state.doc.child(0).attrs.blockSource).toBeTruthy();
    expect(a.editor.state.doc.textContent).toContain("x");

    Object.defineProperty(a.editor.view, "composing", { configurable: true, get: () => false });
    a.editor.view.dispatch(a.editor.state.tr.insertText("y", a.editor.state.doc.child(0).nodeSize - 1));
    expect(a.editor.state.doc.child(0).attrs.blockSource).toBeNull();
    a.editor.destroy();
    b.editor.destroy();
  });

  it("closes a session that resolves after the editor was destroyed", async () => {
    let resolveOpen!: (value: { sessionId: string; role: "seed" }) => void;
    const closed: string[] = [];
    const bridge: LiveBridge = {
      open: () => new Promise((resolve) => { resolveOpen = resolve; }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => { closed.push("close"); },
      subscribe: () => () => undefined,
    };
    const editor = makeEditor("x", [
      createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge }),
    ]);
    await settle();
    editor.destroy();
    resolveOpen({ sessionId: "s", role: "seed" });
    await settle();
    expect(closed).toContain("close");
  });
});

describe("L-E2 reset and undo", () => {
  it("A's undo reverts only A's edit, never B's", async () => {
    const hub = new Hub();
    const a = liveEditor("base\n", hub, "Laptop A");
    const b = liveEditor("base\n", hub, "Laptop B");
    await until("B joined", () => hasJoined(b));
    a.editor.view.dispatch(a.editor.state.tr.insertText("AAA", a.editor.state.doc.content.size - 1));
    await settle();
    b.editor.view.dispatch(b.editor.state.tr.insertText("BBB", b.editor.state.doc.content.size - 1));
    await settle();
    expect(readMarkdown(a.editor)).toContain("AAA");
    expect(readMarkdown(a.editor)).toContain("BBB");
    expect(liveUndo(a.editor)).toBe(true);
    await settle();
    expect(readMarkdown(a.editor)).not.toContain("AAA");
    expect(readMarkdown(a.editor)).toContain("BBB");
    expect(readMarkdown(b.editor)).not.toContain("AAA");
    expect(readMarkdown(b.editor)).toContain("BBB");
    a.editor.destroy();
    b.editor.destroy();
  });
});

describe("L-E2 review probes", () => {
  it("keeps a bind-role local edit when a remote update lands before joined", async () => {
    const baseEditor = makeEditor("base");
    const base = prosemirrorToYDoc(baseEditor.state.doc, "prosemirror");
    baseEditor.destroy();
    let listener: ((event: LiveEvent) => void) | null = null;
    const sent: string[] = [];
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: (_path, update) => { sent.push(update); },
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("base", [
      createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge }),
    ]);
    try {
      await settle();
      listener!({ event: "reset", update: b64(Y.encodeStateAsUpdate(base)) });
      await settle();
      expect(editor.isEditable).toBe(true);
      editor.view.dispatch(editor.state.tr.insertText("BGAP", editor.state.doc.content.size - 1));

      const remote = new Y.Doc();
      Y.applyUpdate(remote, Y.encodeStateAsUpdate(base));
      const frag = remote.getXmlFragment("prosemirror");
      const text = (frag.get(0) as Y.XmlElement).get(0) as Y.XmlText;
      remote.transact(() => { text.insert(text.length, "AREMOTE"); }, "peer");
      listener!({ event: "update", update: b64(Y.encodeStateAsUpdate(remote)) });
      listener!({ event: "joined" });
      await settle();

      expect(sent.length).toBeGreaterThan(0);
      const merged = new Y.Doc();
      Y.applyUpdate(merged, Y.encodeStateAsUpdate(base));
      Y.applyUpdate(merged, unb64(sent.at(-1)!));
      const mergedText = merged.getXmlFragment("prosemirror").toString();
      expect(mergedText).toContain("BGAP");
      expect(mergedText).toContain("AREMOTE");
      remote.destroy();
      merged.destroy();
    } finally {
      editor.destroy();
      base.destroy();
    }
  });

  // The server's state comes as `update`, with no `reset`: after `joined` when the seeding device
  // has not sent its first state yet, before it when this device comes back to the room.
  for (const order of [["joined", "update"], ["update", "joined"]] as const) {
    it(`a page whose first state is an update can be edited (${order.join(", then ")})`, async () => {
      const other = makeEditor("server");
      const state = prosemirrorToYDoc(other.state.doc, "prosemirror");
      other.destroy();
      let listener: ((event: LiveEvent) => void) | null = null;
      const sent: string[] = [];
      const bridge: LiveBridge = {
        open: async () => ({ sessionId: "s", role: "bind" }),
        update: (_path, update) => { sent.push(update); },
        awareness: () => undefined,
        close: () => undefined,
        subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
      };
      const editor = makeEditor("local", [createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge })]);
      try {
        await settle();
        expect(editor.isEditable).toBe(true);
        for (const event of order) {
          listener!(event === "joined" ? { event } : { event, update: b64(Y.encodeStateAsUpdate(state)) });
        }
        expect(editor.isEditable).toBe(true);
        expect(editor.getText().trim()).toBe("server");
        editor.commands.insertContent("X");
        expect(sent.length).toBeGreaterThan(0);
      } finally {
        editor.destroy();
        state.destroy();
      }
    });
  }

  it("a read member stays read-only when the first state is an update", async () => {
    const other = makeEditor("server");
    const state = prosemirrorToYDoc(other.state.doc, "prosemirror");
    other.destroy();
    let listener: ((event: LiveEvent) => void) | null = null;
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async () => ({ ok: true, result: { phase: "ready", vaultId: "v", role: "read" } }),
    };
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("local", [createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge })]);
    try {
      await settle();
      listener!({ event: "update", update: b64(Y.encodeStateAsUpdate(state)) });
      listener!({ event: "joined" });
      expect(editor.getText().trim()).toBe("server");
      expect(editor.options.editable).toBe(false);
      expect(editor.isEditable).toBe(false);
    } finally {
      editor.destroy();
      state.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

  it("after the bind timeout, closes the session and ignores a late reset", async () => {
    vi.useFakeTimers();
    const closed: string[] = [];
    let listener: ((event: LiveEvent) => void) | null = null;
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => { closed.push("close"); },
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("local", [
      createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge }),
    ]);
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(editor.isEditable).toBe(false);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(editor.isEditable).toBe(true);
      expect(closed).toContain("close");
      editor.view.dispatch(editor.state.tr.insertText("TYPED", editor.state.doc.content.size - 1));
      const other = makeEditor("remote");
      const resetDoc = prosemirrorToYDoc(other.state.doc, "prosemirror");
      other.destroy();
      (listener as ((event: LiveEvent) => void) | null)?.({ event: "reset", update: b64(Y.encodeStateAsUpdate(resetDoc)) });
      resetDoc.destroy();
      await vi.advanceTimersByTimeAsync(20);
      expect(readMarkdown(editor)).toContain("TYPED");
      expect(readMarkdown(editor)).not.toContain("remote");
    } finally {
      editor.destroy();
      vi.useRealTimers();
    }
  });
});

describe("L-E2 keyboard undo and reset", () => {
  it("Mod-Z from the keyboard uses Yjs undo while live", async () => {
    const hub = new Hub();
    const a = liveEditor("base\n", hub, "Laptop A");
    const b = liveEditor("base\n", hub, "Laptop B");
    await until("B joined", () => hasJoined(b));
    a.editor.view.dispatch(a.editor.state.tr.insertText("AAA", a.editor.state.doc.content.size - 1));
    await settle();
    b.editor.view.dispatch(b.editor.state.tr.insertText("BBB", b.editor.state.doc.content.size - 1));
    await settle();

    const view = a.editor.view;
    const event = new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true });
    const handled = view.someProp("handleKeyDown", (handler) => handler(view, event));
    expect(handled).toBe(true);
    await settle();
    expect(readMarkdown(a.editor)).not.toContain("AAA");
    expect(readMarkdown(a.editor)).toContain("BBB");
    expect(readMarkdown(b.editor)).not.toContain("AAA");
    expect(readMarkdown(b.editor)).toContain("BBB");
    a.editor.destroy();
    b.editor.destroy();
  });

  it("a reset after joined replaces the text and sync keeps working", async () => {
    const hub = new Hub();
    const a = liveEditor("original state\n", hub, "Laptop A");
    await until("A joined", () => hasJoined(a));
    hub.reset("replaced state\n");
    await settle();
    expect(readMarkdown(a.editor)).toContain("replaced state");
    expect(readMarkdown(a.editor)).not.toContain("original state");

    const b = liveEditor("local copy\n", hub, "Laptop B");
    await until("B joined", () => hasJoined(b));
    a.editor.view.dispatch(a.editor.state.tr.insertText("MORE", a.editor.state.doc.content.size - 1));
    await settle();
    expect(readMarkdown(b.editor)).toContain("replaced state");
    expect(readMarkdown(b.editor)).toContain("MORE");
    a.editor.destroy();
    b.editor.destroy();
  });
});

describe("L-U1 presence and carets", () => {
  it("dispatches peer presence on joined/left and clears it with the session", async () => {
    let listener: ((event: LiveEvent) => void) | null = null;
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "seed" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const seen: Array<Array<{ id: string; name: string }>> = [];
    const onPresence = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: string; peers?: Array<{ id: string; name: string }> }>).detail;
      if (detail?.pageId === "page") seen.push(detail.peers ?? []);
    };
    window.addEventListener("gumply:live-peers", onPresence);
    const editor = makeEditor("one", [
      createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge }),
    ]);
    try {
      await settle();
      expect(seen.flat()).toHaveLength(0);
      // Membership comes from peer (device id only) …
      listener!({ event: "peer", peer: "joined", device: "d1" });
      expect(seen.at(-1)).toEqual([{ id: "d1", name: "" }]);
      // … and the name only from the decrypted awareness event.
      listener!({ event: "awareness", device: "d1", deviceName: "Laptop" });
      expect(seen.at(-1)).toEqual([{ id: "d1", name: "Laptop" }]);
      listener!({ event: "peer", peer: "joined", device: "d2" });
      listener!({ event: "awareness", device: "d2", deviceName: "Desktop" });
      expect(seen.at(-1)).toEqual([{ id: "d1", name: "Laptop" }, { id: "d2", name: "Desktop" }]);
      listener!({ event: "peer", device: "ghost", deviceName: "Ghost" });
      expect(seen.at(-1)).toEqual([{ id: "d1", name: "Laptop" }, { id: "d2", name: "Desktop" }]);
      listener!({ event: "peer", peer: "left", device: "d1" });
      expect(seen.at(-1)).toEqual([{ id: "d2", name: "Desktop" }]);
      // y-protocols also broadcasts the departing client's awareness removal.
      listener!({ event: "awareness", device: "d1", deviceName: "Laptop" });
      expect(seen.at(-1)).toEqual([{ id: "d2", name: "Desktop" }]);
      listener!({ event: "ended" });
      expect(seen.at(-1)).toEqual([]);
      editor.destroy();
      expect(seen.at(-1)).toEqual([]);
    } finally {
      window.removeEventListener("gumply:live-peers", onPresence);
      editor.destroy();
    }
  });

  it("#82nmu3ma: a device joining a page others are in sees them at once, not at the next 15 s renewal", async () => {
    // Real timers, against a 15 s renewal: under fake ones, carets of later tests in this file break.
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Three devices' editors (each on its own path: one path twice in this process would be a split
    // view) over a relay that, like the server, names the sender of an awareness and tells the room
    // when a device joins. A joiner gets no `peer joined` for who is already there.
    const listeners = new Map<string, (event: LiveEvent) => void>();
    const sent = new Map<string, Uint8Array[]>();
    const names: Record<string, string> = { dA: "Laptop A", dB: "Desktop B", dC: "Tablet C" };
    const count = (device: string) => sent.get(device)?.length ?? 0;
    const bridgeFor = (device: string): LiveBridge => ({
      open: async () => ({ sessionId: device, role: "seed" }),
      update: () => undefined,
      awareness: (_path, awareness) => {
        sent.set(device, [...(sent.get(device) ?? []), unb64(awareness)]);
        for (const [other, listener] of listeners) if (other !== device) listener({ event: "awareness", awareness, device, deviceName: names[device]! });
      },
      close: () => { listeners.delete(device); },
      subscribe: (_id, _path, next) => { listeners.set(device, next); return () => listeners.delete(device); },
    });
    const open = (device: string) => makeEditor("one", [createLiveExtension({ pageId: device, path: `${device}/page.md`, kind: "page", bridge: bridgeFor(device), user: { name: names[device]! } })]);
    const join = (device: string) => {
      for (const [other, listener] of listeners) if (other !== device) listener({ event: "peer", peer: "joined", device });
      listeners.get(device)!({ event: "joined" });
    };
    /** How many devices' states one awareness frame carries. */
    const clientsIn = (frame: Uint8Array) => {
      const probe = new Awareness(new Y.Doc());
      probe.setLocalState(null);
      applyAwarenessUpdate(probe, frame, "probe");
      const size = probe.getStates().size;
      probe.destroy();
      return size;
    };
    const seen: Array<{ pageId?: string; names: string[] }> = [];
    const onPresence = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: string; peers?: Array<{ name: string }> }>).detail;
      seen.push({ pageId: detail?.pageId, names: (detail?.peers ?? []).map((peer) => peer.name) });
    };
    const shownOn = (device: string) => [...(seen.filter((entry) => entry.pageId === device).at(-1)?.names ?? [])].sort();
    window.addEventListener("gumply:live-peers", onPresence);
    const editors: Editor[] = [];
    try {
      editors.push(open("dB"));
      await wait(10);
      join("dB");
      await wait(10);
      editors.push(open("dC"));
      await wait(10);
      join("dC");
      await wait(10);
      // B and C are in the room, and B knows C's state. A opens the page only now: what they said
      // on their joins went by before A was there.
      editors.push(open("dA"));
      await wait(10);
      // Another device's arrival before A's own room answered: A says nothing yet.
      listeners.get("dA")!({ event: "peer", peer: "joined", device: "dD" });
      await wait(10);
      expect(count("dA")).toBe(0);
      listeners.get("dA")!({ event: "peer", peer: "left", device: "dD" });
      expect(shownOn("dA")).toEqual([]);
      const fromB = count("dB");
      const fromC = count("dC");
      join("dA");
      await wait(500);
      expect(shownOn("dA")).toEqual(["Desktop B", "Tablet C"]);
      // Each answered A's arrival once, with its own state only (B doesn't speak for C).
      expect(count("dB") - fromB).toBe(1);
      expect(count("dC") - fromC).toBe(1);
      expect(clientsIn(sent.get("dB")!.at(-1)!)).toBe(1);
      expect(clientsIn(sent.get("dC")!.at(-1)!)).toBe(1);
      // A's own join said its state once; nobody's answer is answered back.
      const after = ["dA", "dB", "dC"].map(count);
      // A leave isn't answered either.
      listeners.get("dB")!({ event: "peer", peer: "left", device: "dC" });
      await wait(500);
      expect(["dA", "dB", "dC"].map(count)).toEqual(after);
    } finally {
      window.removeEventListener("gumply:live-peers", onPresence);
      for (const editor of editors) editor.destroy();
    }
  });

  it("an awareness update that adds a client establishes membership (late joiner)", async () => {
    let listener: ((event: LiveEvent) => void) | null = null;
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "seed" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const seen: Array<Array<{ id: string; name: string }>> = [];
    const onPresence = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: string; peers?: Array<{ id: string; name: string }> }>).detail;
      if (detail?.pageId === "page") seen.push(detail.peers ?? []);
    };
    window.addEventListener("gumply:live-peers", onPresence);
    const editor = makeEditor("one", [
      createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge }),
    ]);
    try {
      await settle();
      const peerDoc = new Y.Doc();
      const awareness = new Awareness(peerDoc);
      awareness.setLocalStateField("user", { name: "Laptop" });
      const bytes = encodeAwarenessUpdate(awareness, [...awareness.getStates().keys()]);
      // No previous `peer joined` for this device: a late joiner learns it from awareness.
      listener!({ event: "awareness", device: "d9", deviceName: "Laptop", awareness: b64(bytes) });
      expect(seen.at(-1)).toEqual([{ id: "d9", name: "Laptop" }]);
      editor.destroy();
    } finally {
      window.removeEventListener("gumply:live-peers", onPresence);
      editor.destroy();
    }
  });

  it("a third device's awareness does not relabel an existing caret", async () => {
    const hub = new Hub();
    const a = liveEditor("one\n", hub, "Laptop A", { announceName: "Laptop A" });
    const b = liveEditor("one\n", hub, "Laptop B", { announceName: "Laptop B" });
    const c = liveEditor("one\n", hub, "Laptop C", { announceName: "Laptop C" });
    await until("C joined", () => hasJoined(c));
    const select = (editor: typeof a.editor) => {
      Object.defineProperty(editor.view, "hasFocus", { configurable: true, value: () => true });
      editor.commands.selectAll();
    };
    select(b.editor);
    await settle();
    select(c.editor);
    await settle();
    const labels = [...a.editor.view.dom.querySelectorAll(".ProseMirror-yjs-cursor")].map((node) => node.textContent ?? "");
    expect(labels.some((text) => text.includes("Laptop B"))).toBe(true);
    expect(labels.some((text) => text.includes("Laptop C"))).toBe(true);
    a.editor.destroy();
    b.editor.destroy();
    c.editor.destroy();
  });

  it("keeps a peer caret's label and colour across a reset", async () => {
    const hub = new Hub();
    const a = liveEditor("one\n", hub, "Laptop A", { announceName: "Laptop A" });
    const b = liveEditor("one\n", hub, "Laptop B", { announceName: "Laptop B" });
    await until("B joined", () => hasJoined(b));
    const select = () => {
      Object.defineProperty(b.editor.view, "hasFocus", { configurable: true, value: () => true });
      b.editor.commands.selectAll();
    };
    select();
    await settle();
    const before = a.editor.view.dom.querySelector(".ProseMirror-yjs-cursor") as HTMLElement | null;
    expect(before?.textContent).toContain("Laptop B");
    const colour = before?.style.borderColor;
    const expected = deviceColor("Laptop B");
    const rgb = `rgb(${parseInt(expected.slice(1, 3), 16)}, ${parseInt(expected.slice(3, 5), 16)}, ${parseInt(expected.slice(5, 7), 16)})`;
    expect(colour).toBe(rgb);

    hub.reset("one\n");
    await settle();
    select();
    await settle();
    const after = a.editor.view.dom.querySelector(".ProseMirror-yjs-cursor") as HTMLElement | null;
    expect(after?.textContent).toContain("Laptop B");
    expect(after?.style.borderColor).toBe(colour);
    a.editor.destroy();
    b.editor.destroy();
  });
});

describe("L-U1 production bridge peer shape", () => {
  it("reads peerEvent joined/left from the kind:live channel", async () => {
    setupDom();
    let emit: ((state: unknown) => void) | null = null;
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emit = callback; return () => { emit = null; }; },
      command: async () => ({ ok: true, result: { sessionId: "s", role: "seed" } }),
    };
    const { windowLiveBridge } = await import("../src/editor/live/live-extension.js");
    const bridge = windowLiveBridge();
    expect(bridge).not.toBeNull();
    const events: LiveEvent[] = [];
    bridge!.subscribe("s", "page.md", (event) => events.push(event));
    emit!({ kind: "live", sessionId: "s", event: "peer", device: "d1", peerEvent: "joined" });
    emit!({ kind: "live", sessionId: "s", event: "peer", device: "d1", peerEvent: "left" });
    emit!({ kind: "live", sessionId: "s", event: "diverged", copyPath: "notes/copy.md" });
    expect(events).toEqual([
      expect.objectContaining({ event: "peer", peer: "joined", device: "d1" }),
      expect.objectContaining({ event: "peer", peer: "left", device: "d1" }),
      expect.objectContaining({ event: "diverged", copyPath: "notes/copy.md" }),
    ]);
    delete (window as unknown as { gumplySync?: unknown }).gumplySync;
  });
});

describe("L-U2 live page states", () => {
  it("offline/online events drive the page-state channel and ended clears it", async () => {
    let listener: ((event: LiveEvent) => void) | null = null;
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "seed" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const states: Array<{ active?: boolean; offline?: boolean; readOnly?: boolean }> = [];
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: string }>).detail;
      if (detail?.pageId === "page") states.push(detail as never);
    };
    window.addEventListener("gumply:live-page-state", onState);
    const editor = makeEditor("one", [
      createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge }),
    ]);
    try {
      await settle();
      expect(states.at(-1)?.active).toBe(true);
      listener!({ event: "offline" });
      expect(states.at(-1)?.offline).toBe(true);
      listener!({ event: "online" });
      expect(states.at(-1)?.offline).toBe(false);
      listener!({ event: "diverged", copyPath: "notes/copy.md" });
      expect((states.at(-1) as { outside?: unknown }).outside).toEqual({ copyPath: "notes/copy.md" });
      listener!({ event: "ended", seq: 1 });
      expect((states.at(-1) as { outside?: unknown }).outside).toBeNull();
    } finally {
      window.removeEventListener("gumply:live-page-state", onState);
      editor.destroy();
    }
  });

  it("#m4xra6w8: a bound page says it is connecting while its open is pending, and stops once live", async () => {
    let answer!: (value: { sessionId: string; role: "seed" }) => void;
    const bridge: LiveBridge = {
      open: () => new Promise((resolve) => { answer = resolve; }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    };
    const states: Array<{ active?: boolean; connecting?: boolean }> = [];
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: string }>).detail;
      if (detail?.pageId === "page") states.push(detail as never);
    };
    window.addEventListener("gumply:live-page-state", onState);
    const editor = makeEditor("one", [
      createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge }),
    ]);
    try {
      await settle();
      expect(states.at(-1)?.connecting).toBe(true);
      expect(states.at(-1)?.active).toBe(false);
      answer({ sessionId: "s", role: "seed" });
      await settle();
      expect(states.at(-1)?.connecting).toBe(false);
      expect(states.at(-1)?.active).toBe(true);
    } finally {
      window.removeEventListener("gumply:live-page-state", onState);
      editor.destroy();
    }
  });

  it("a read-role member is bound but the editor rejects input", async () => {
    setupDom();
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async () => ({ ok: true, result: { phase: "ready", vaultId: "v", role: "read", deviceName: "Laptop" } }),
    };
    let listener: ((event: LiveEvent) => void) | null = null;
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "seed" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("read me", [
      createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge }),
    ]);
    try {
      await settle();
      await expect.poll(() => editor.isEditable, { timeout: 2_000 }).toBe(false);
      expect(editor.view.editable).toBe(false);
      // The session is still bound, so awareness/carets can arrive.
      expect(listener).not.toBeNull();
    } finally {
      editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });
});

describe("L-U2 ruled diverged and gating", () => {
  it("a diverged event through windowLiveBridge reaches the page state with copyPath", async () => {
    setupDom();
    let emit: ((state: unknown) => void) | null = null;
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emit = callback; return () => { emit = null; }; },
      command: async (name: string) => name === "sync.state"
        ? ({ ok: true, result: { phase: "ready", vaultId: "v", role: "edit", deviceName: "Laptop" } })
        : ({ ok: true, result: { sessionId: "s", role: "seed" } }),
    };
    const { windowLiveBridge } = await import("../src/editor/live/live-extension.js");
    const states: Array<{ active?: boolean; outside?: unknown }> = [];
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: string }>).detail;
      if (detail?.pageId === "page") states.push(detail as never);
    };
    window.addEventListener("gumply:live-page-state", onState);
    const editor = makeEditor("one", [
      createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge: windowLiveBridge() }),
    ]);
    try {
      await settle();
      emit!({ kind: "live", path: "page.md", sessionId: "s", event: "diverged", copyPath: "notes/Plan (conflict copy 2026-12-10).md" });
      expect((states.at(-1) as { outside?: unknown }).outside).toEqual({ copyPath: "notes/Plan (conflict copy 2026-12-10).md" });
    } finally {
      window.removeEventListener("gumply:live-page-state", onState);
      editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

  it("#zcd4ejnt: an event with no session yet reaches only the page whose path it names", async () => {
    setupDom();
    // Main emits sessionId "" for a page whose room isn't joined yet (offline, online, closed).
    const listeners = new Set<(state: unknown) => void>();
    const emit = (state: unknown) => { for (const listener of [...listeners]) listener(state); };
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { listeners.add(callback); return () => { listeners.delete(callback); }; },
      command: async (name: string, input?: { path?: string }) => name === "sync.state"
        ? ({ ok: true, result: { phase: "ready", vaultId: "v", role: "edit", deviceName: "Laptop" } })
        : ({ ok: true, result: { sessionId: input?.path === "a.md" ? "sa" : "sb", role: "seed" } }),
    };
    const { windowLiveBridge } = await import("../src/editor/live/live-extension.js");
    const states = new Map<string, Array<{ offline?: boolean }>>([["a", []], ["b", []]]);
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<{ pageId?: string }>).detail;
      states.get(detail?.pageId ?? "")?.push(detail as never);
    };
    window.addEventListener("gumply:live-page-state", onState);
    const a = makeEditor("one", [createLiveExtension({ pageId: "a", path: "a.md", kind: "page", bridge: windowLiveBridge() })]);
    const b = makeEditor("two", [createLiveExtension({ pageId: "b", path: "b.md", kind: "page", bridge: windowLiveBridge() })]);
    try {
      await settle();
      expect(states.get("a")!.at(-1)?.offline).toBeFalsy();
      expect(states.get("b")!.at(-1)?.offline).toBeFalsy();
      emit({ kind: "live", path: "a.md", sessionId: "", event: "offline" });
      expect(states.get("a")!.at(-1)?.offline).toBe(true);
      expect(states.get("b")!.at(-1)?.offline).toBeFalsy();
    } finally {
      window.removeEventListener("gumply:live-page-state", onState);
      a.destroy();
      b.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

  it("#zcd4ejnt: the bridge's filter matches an empty session id by path only", async () => {
    setupDom();
    let emit: ((state: unknown) => void) | null = null;
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emit = callback; return () => { emit = null; }; },
      command: async () => ({ ok: true, result: {} }),
    };
    const { windowLiveBridge } = await import("../src/editor/live/live-extension.js");
    const events: LiveEvent[] = [];
    windowLiveBridge()!.subscribe("", "b.md", (event) => events.push(event));
    emit!({ kind: "live", path: "a.md", sessionId: "", event: "closed" });
    emit!({ kind: "live", sessionId: "", event: "closed" });
    expect(events).toEqual([]);
    emit!({ kind: "live", path: "b.md", sessionId: "", event: "closed" });
    expect(events).toEqual([expect.objectContaining({ event: "closed" })]);
    delete (window as unknown as { gumplySync?: unknown }).gumplySync;
  });

  it("#k45ep9f4: a refused rejoin or a full room makes a normal page that says live is paused; a room that ended doesn't", async () => {
    for (const { reason, code } of [{ reason: "refused", code: "live_session_full" }, { reason: undefined, code: undefined }]) {
      setupDom();
      let emit: ((state: unknown) => void) | null = null;
      (window as unknown as { gumplySync: unknown }).gumplySync = {
        onState: (callback: (state: unknown) => void) => { emit = callback; return () => { emit = null; }; },
        command: async (name: string) => name === "sync.state"
          ? ({ ok: true, result: { phase: "ready", vaultId: "v", role: "edit", deviceName: "Laptop" } })
          : ({ ok: true, result: { sessionId: "s", role: "seed" } }),
      };
      const { windowLiveBridge } = await import("../src/editor/live/live-extension.js");
      const unavailable: unknown[] = [];
      const onUnavailable = (event: Event) => unavailable.push((event as CustomEvent).detail);
      window.addEventListener("gumply:live-unavailable", onUnavailable);
      const editor = makeEditor("one", [
        createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge: windowLiveBridge() }),
      ]);
      try {
        await settle();
        emit!({ kind: "live", path: "page.md", sessionId: "s", event: "ended", seq: 0, ...(reason ? { reason } : {}), ...(code ? { code } : {}) });
        emit!({ kind: "live", path: "page.md", sessionId: "s", event: "closed" });
        expect(unavailable).toEqual(reason ? [{ pageId: "page", ...(code ? { code } : {}) }] : []);
        expect(editor.isEditable).toBe(true);
      } finally {
        window.removeEventListener("gumply:live-unavailable", onUnavailable);
        editor.destroy();
        delete (window as unknown as { gumplySync?: unknown }).gumplySync;
      }
    }
  });

  it("a read member is gated before a deferred open and never sends a seed", async () => {
    setupDom();
    let resolveOpen!: (value: { sessionId: string; role: "seed" }) => void;
    const order: string[] = [];
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async (name: string) => {
        order.push(name);
        return { ok: true, result: { phase: "ready", vaultId: "v", role: "read", deviceName: "Laptop" } };
      },
    };
    let updates = 0;
    const bridge: LiveBridge = {
      open: () => new Promise((resolve) => { order.push("open"); resolveOpen = resolve; }),
      update: () => { updates += 1; },
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    };
    const editor = makeEditor("read me", [
      createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge }),
    ]);
    try {
      await settle();
      expect(order[0]).toBe("sync.state");
      expect(order).toContain("open");
      expect(editor.isEditable).toBe(false);
      resolveOpen({ sessionId: "s", role: "seed" });
      await settle();
      expect(updates).toBe(0);
    } finally {
      editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

  it("an unsynchronized page stays editable and never opens a session", async () => {
    setupDom();
    const opened = vi.fn();
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async () => ({ ok: true, result: { phase: "ready", role: "owner" } }),
    };
    const bridge: LiveBridge = {
      open: async () => { opened(); return { sessionId: "s", role: "seed" }; },
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    };
    const editor = makeEditor("local", [
      createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge }),
    ]);
    try {
      expect(editor.isEditable).toBe(true);
      await settle();
      expect(opened).not.toHaveBeenCalled();
      expect(editor.isEditable).toBe(true);
    } finally {
      editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

});

describe("L-W1 session filtering after open", () => {
  it("drops a stale closed for another session on the same path, and binds on reset", async () => {
    setupDom();
    let emit: ((state: unknown) => void) | null = null;
    let resolveOpen: (() => void) | null = null;
    const source = makeEditor("server");
    const ydoc = prosemirrorToYDoc(source.state.doc, "prosemirror");
    const serverUpdate = b64(Y.encodeStateAsUpdate(ydoc));
    ydoc.destroy();
    source.destroy();
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: (callback: (state: unknown) => void) => { emit = callback; return () => { emit = null; }; },
      command: async (name: string) => {
        if (name === "sync.state") return { ok: true, result: { phase: "ready", vaultId: "v", role: "edit", deviceName: "Laptop" } };
        if (name === "sync.live.open") {
          return await new Promise((resolve) => {
            resolveOpen = () => resolve({ ok: true, result: { sessionId: "new", role: "bind" } });
          });
        }
        return { ok: true, result: null };
      },
    };
    const { windowLiveBridge } = await import("../src/editor/live/live-extension.js");
    const editor = makeEditor("local", [createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge: windowLiveBridge() })]);
    try {
      await settle();
      // A stale session's `closed` for the same path arrives before open resolves (buffered).
      emit!({ kind: "live", path: "page.md", sessionId: "old", event: "closed" });
      await settle();
      resolveOpen!();
      await settle();
      // The stale close was dropped: the page still waits for the new session's reset.
      expect(editor.getText().trim()).toBe("local");
      emit!({ kind: "live", path: "page.md", sessionId: "new", event: "reset", update: serverUpdate });
      emit!({ kind: "live", path: "page.md", sessionId: "new", event: "joined" });
      await settle();
      expect(editor.isEditable).toBe(true);
      expect(editor.getText().trim()).toBe("server");
    } finally {
      editor.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });
});

describe("L-E3b renderer mapping seam", () => {
  it("maps a differing joiner at reset and applies the mapped state", async () => {
    let listener: ((event: LiveEvent) => void) | null = null;
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("Base line, changed.", [
      createLiveExtension({ pageId: "page", path: "page.md", kind: "page", bridge }),
    ]);
    const baseEditor = makeEditor("Base line.");
    const session = prosemirrorToYDoc(baseEditor.state.doc, "prosemirror");
    baseEditor.destroy();
    try {
      await settle();
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap;
      expect(map).toBeTypeOf("function");
      await expect(map!({ mode: "join", pageId: "page.md", serverState: b64(Y.encodeStateAsUpdate(session)), base: "Base line.", text: "Base line, changed." })).resolves.toEqual({ mapped: true });
      // The room's first text is the base only if it is the version this device synced.
      const first = { mode: "join", pageId: "page.md", serverState: b64(Y.encodeStateAsUpdate(session)), history: [b64(Y.encodeStateAsUpdate(session))], text: "Base line, changed." };
      await expect(map!(first)).resolves.toEqual({ mapped: false });
      await expect(map!({ ...first, synced: "Other line." })).resolves.toEqual({ mapped: false });
      await expect(map!({ ...first, synced: "Base line." })).resolves.toEqual({ mapped: true });
      // Must 6: a request for another page (main keys by "<id>.md") never maps into this editor.
      await expect(map!({ mode: "join", pageId: "other.md", serverState: b64(Y.encodeStateAsUpdate(session)), base: "Base line.", text: "Base line, changed." })).resolves.toEqual({ mapped: false, gone: true });
      listener!({ event: "reset", update: b64(Y.encodeStateAsUpdate(session)) });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(readMarkdown(editor)).toBe("Base line, changed.");
    } finally {
      editor.destroy();
      session.destroy();
    }
  });

  it("#5tuxvscu: says an earlier room's state as this page's text, for main to keep as a copy (the page itself unchanged)", async () => {
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    };
    const editor = makeEditor("The file's text.", [
      createLiveExtension({ pageId: "kept", path: "kept.md", kind: "page", bridge }),
    ]);
    const earlierEditor = makeEditor("Typed in the **earlier** room.\n\n- an item");
    const earlier = prosemirrorToYDoc(earlierEditor.state.doc, "prosemirror");
    earlierEditor.destroy();
    try {
      await settle();
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean; text?: string }> }).__gumplyLiveMap;
      await expect(map!({ mode: "kept", pageId: "kept.md", state: b64(Y.encodeStateAsUpdate(earlier)) }))
        .resolves.toEqual({ mapped: true, text: "Typed in the **earlier** room.\n\n- an item" });
      expect(readMarkdown(editor)).toBe("The file's text.");
      // Another page's request is not this editor's to answer.
      await expect(map!({ mode: "kept", pageId: "other.md", state: b64(Y.encodeStateAsUpdate(earlier)) })).resolves.toEqual({ mapped: false, gone: true });
    } finally {
      editor.destroy();
      earlier.destroy();
    }
  });

  it("maps a two-line local edit against a peer-changed server state (Must 1)", async () => {
    let listener: ((event: LiveEvent) => void) | null = null;
    const updates: string[] = [];
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: (_path, update) => { updates.push(update); },
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("Alpha local\n\nBeta", [
      createLiveExtension({ pageId: "p2", path: "p2.md", kind: "page", bridge }),
    ]);
    const current = makeEditor("Alpha\n\nBeta peer");
    const session = prosemirrorToYDoc(current.state.doc, "prosemirror");
    current.destroy();
    try {
      await settle();
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap;
      await expect(map!({ mode: "join", pageId: "p2.md", serverState: b64(Y.encodeStateAsUpdate(session)), base: "Alpha\n\nBeta", text: "Alpha local\n\nBeta" })).resolves.toEqual({ mapped: true });
      listener!({ event: "reset", update: b64(Y.encodeStateAsUpdate(session)) });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const text = readMarkdown(editor);
      expect(text).toContain("Alpha local");
      expect(text).toContain("Beta peer");
      // Must A: on `joined` the mapped update is sent and a peer converges on it.
      listener!({ event: "joined" });
      await settle();
      expect(updates.length).toBeGreaterThan(0);
      for (const update of updates) Y.applyUpdate(session, unb64(update));
      expect(JSON.stringify(yDocToProsemirrorJSON(session, "prosemirror"))).toContain("Alpha local");
    } finally {
      editor.destroy();
      session.destroy();
    }
  });

  it("a joiner's change to another line merges with a space the room typed at a line's end, and the space stays (#fd78ftkj)", async () => {
    let listener: ((event: LiveEvent) => void) | null = null;
    const updates: string[] = [];
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: (_path, update) => { updates.push(update); },
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("Alpha local\n\nMiddle\n\nBeta", [createLiveExtension({ pageId: "p7", path: "p7.md", kind: "page", bridge })]);
    // The room: someone typed a space at the end of the middle line.
    const typing = makeEditor("Alpha\n\nMiddle\n\nBeta");
    let end = 0;
    typing.state.doc.descendants((node, pos) => { if (node.isTextblock && node.textContent === "Middle") end = pos + node.nodeSize - 1; return !node.isTextblock; });
    typing.view.dispatch(typing.state.tr.insertText(" ", end));
    const session = prosemirrorToYDoc(typing.state.doc, "prosemirror");
    typing.destroy();
    const lines = () => {
      const out: string[] = [];
      editor.state.doc.descendants((node) => { if (node.isTextblock) { out.push(node.textContent); return false; } return true; });
      return out;
    };
    try {
      await settle();
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap!;
      await expect(map({ mode: "join", pageId: "p7.md", serverState: b64(Y.encodeStateAsUpdate(session)), base: "Alpha\n\nMiddle\n\nBeta", text: "Alpha local\n\nMiddle\n\nBeta" })).resolves.toEqual({ mapped: true });
      listener!({ event: "reset", update: b64(Y.encodeStateAsUpdate(session)) });
      listener!({ event: "joined" });
      await settle();
      expect(lines()).toEqual(["Alpha local", "Middle ", "Beta"]);
      for (const update of updates) Y.applyUpdate(session, unb64(update));
      const room = editor.schema.nodeFromJSON(yDocToProsemirrorJSON(session, "prosemirror"));
      expect(room.child(1).textContent).toBe("Middle ");
      expect(room.child(0).textContent).toBe("Alpha local");
    } finally {
      editor.destroy();
      session.destroy();
    }
  });

  it("a joiner's own change is sent when the room's first text came after it joined (#4mftbax5)", async () => {
    let listener: ((event: LiveEvent) => void) | null = null;
    const updates: string[] = [];
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: (_path, update) => { updates.push(update); },
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("Alpha local\n\nBeta", [createLiveExtension({ pageId: "p6", path: "p6.md", kind: "page", bridge })]);
    const seeding = makeEditor("Alpha\n\nBeta");
    const session = prosemirrorToYDoc(seeding.state.doc, "prosemirror");
    seeding.destroy();
    try {
      await settle();
      listener!({ event: "joined" });
      const first = b64(Y.encodeStateAsUpdate(session));
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap!;
      await expect(map({ mode: "join", pageId: "p6.md", serverState: first, history: [first], synced: "Alpha\n\nBeta", text: "Alpha local\n\nBeta" })).resolves.toEqual({ mapped: true });
      listener!({ event: "reset", update: first });
      expect(editor.isEditable).toBe(true);
      for (const update of updates) Y.applyUpdate(session, unb64(update));
      expect(JSON.stringify(yDocToProsemirrorJSON(session, "prosemirror"))).toContain("Alpha local");
      // Once: what's typed next goes out on its own.
      const sent = updates.length;
      editor.commands.insertContent("X");
      expect(updates.length).toBe(sent + 1);
    } finally {
      editor.destroy();
      session.destroy();
    }
  });

  it("maps a joiner whose file has frontmatter (the current page carries it)", async () => {
    let listener: ((event: LiveEvent) => void) | null = null;
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("Base line, changed.", [
      createLiveExtension({ pageId: "p4", path: "p4.md", kind: "page", bridge }),
    ]);
    const current = makeEditor("Base line.");
    const session = prosemirrorToYDoc(current.state.doc, "prosemirror");
    current.destroy();
    try {
      await settle();
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap;
      await expect(map!({
        mode: "join",
        pageId: "p4.md",
        serverState: b64(Y.encodeStateAsUpdate(session)),
        base: "---\ntitle: X\n---\n\nBase line.",
        text: "---\ntitle: X\ntags: [new]\n---\n\nBase line, changed.",
      })).resolves.toEqual({ mapped: true });
    } finally {
      editor.destroy();
      session.destroy();
    }
  });

  it("an outside change of only the properties is taken as it is: the text stays, the version and the file's text are handed on", async () => {
    const hub = new Hub();
    const seen: unknown[][] = [];
    const live = liveEditor("Alpha typed", hub, "Laptop A", { onOutsideAccounted: (...args) => seen.push(args) });
    const editor = live.editor;
    try {
      await until("A joined", () => hasJoined(live));
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap!;
      const request = { mode: "outside", pageId: "page.md", base: "---\ntags: []\n---\n\nAlpha\n", frontmatter: "---\ntags: []\n---\n" };
      await expect(map({ ...request, text: "---\ntags:\n  - new\n---\n\nAlpha\n", version: "v2" })).resolves.toEqual({ mapped: true });
      expect(seen).toEqual([["v2", parseFrontmatter("---\ntags:\n  - new\n---\n\nAlpha\n").content]]);
      await settle();
      expect(readMarkdown(editor)).toBe("Alpha typed");
      // Properties and text together still go to a copy.
      await expect(map({ ...request, text: "---\ntags:\n  - new\n---\n\nAlpha, rewritten\n", version: "v3" })).resolves.toEqual({ mapped: false });
      expect(seen).toHaveLength(1);
    } finally {
      editor.destroy();
    }
  });

  it("keeps an earlier editor's mapper when a second editor on the path goes away (split view)", async () => {
    const mkBridge = (): LiveBridge => ({
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    });
    const first = makeEditor("Alpha", [createLiveExtension({ pageId: "p5", path: "p5.md", kind: "page", bridge: mkBridge() })]);
    const second = makeEditor("Alpha", [createLiveExtension({ pageId: "p5", path: "p5.md", kind: "page", bridge: mkBridge() })]);
    const session = prosemirrorToYDoc(first.state.doc, "prosemirror");
    try {
      await settle();
      second.destroy();
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap;
      await expect(map!({ mode: "join", pageId: "p5.md", serverState: b64(Y.encodeStateAsUpdate(session)), base: "Alpha", text: "Alpha, changed" })).resolves.toEqual({ mapped: true });
    } finally {
      first.destroy();
      session.destroy();
    }
  });

  it("does not map a conflicting local edit (Must 1)", async () => {
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    };
    const editor = makeEditor("The quick blue fox", [
      createLiveExtension({ pageId: "p3", path: "p3.md", kind: "page", bridge }),
    ]);
    const current = makeEditor("The quick red fox");
    const session = prosemirrorToYDoc(current.state.doc, "prosemirror");
    current.destroy();
    try {
      await settle();
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap;
      await expect(map!({ mode: "join", pageId: "p3.md", serverState: b64(Y.encodeStateAsUpdate(session)), base: "The quick brown fox", text: "The quick blue fox" })).resolves.toEqual({ mapped: false });
    } finally {
      editor.destroy();
      session.destroy();
    }
  });

  it("an outside write merges against the older base and keeps peer edits (Must 2)", async () => {
    const hub = new Hub();
    const a = liveEditor("Alpha\n\nBeta peer", hub, "Laptop A");
    const b = liveEditor("Alpha\n\nBeta peer", hub, "Laptop B");
    const editor = a.editor;
    const peer = b.editor;
    try {
      await until("A and B joined", () => hasJoined(a) && hasJoined(b));
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap;
      await expect(map!({ mode: "outside", pageId: "page.md", base: "Alpha\n\nBeta", text: "Alpha outside\n\nBeta" })).resolves.toEqual({ mapped: true });
      await settle();
      const text = readMarkdown(editor);
      expect(text).toContain("Alpha outside");
      expect(text).toContain("Beta peer");
      // The mapped outside edit is relayed to the other device live.
      await settle();
      expect(readMarkdown(peer)).toContain("Alpha outside");
    } finally {
      editor.destroy();
      peer.destroy();
    }
  });

  it("maps an outside write against the live doc and applies it", async () => {
    const hub = new Hub();
    const live = liveEditor("Base line.", hub, "Laptop A");
    const editor = live.editor;
    try {
      await until("A joined", () => hasJoined(live));
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap;
      await expect(map!({ mode: "outside", pageId: "page.md", base: "Base line.", text: "Base line, outside." })).resolves.toEqual({ mapped: true });
      await settle();
      expect(readMarkdown(editor)).toBe("Base line, outside.");
    } finally {
      editor.destroy();
    }
  });

  // #y5vqbz24 (hunt 5, edit 1): someone is typing " a1" on the middle line, and has just typed its
  // space, when another app changes only the top line.
  // The page with and without properties, as main asks (`frontmatter` is the file's properties).
  describe.each([
    ["no properties", ""],
    ["properties", "---\ntitle: Out 0\ntags: []\n---\n"],
  ])("an outside write to another line while a line ends in a typed space (%s)", (_name, frontmatter) => {
    const page = "Top line.\n\nMiddle line. a0\n\nBottom line. b0";
    const file = (body: string) => (frontmatter ? `${frontmatter}\n${body}` : body);
    async function typingSpace() {
      const hub = new Hub();
      const a = liveEditor(page, hub, "Laptop A");
      const b = liveEditor(page, hub, "Laptop B");
      await until("B joined", () => hasJoined(b));
      let end = -1;
      a.editor.state.doc.descendants((node, pos) => {
        if (end < 0 && node.isTextblock && node.textContent === "Middle line. a0") end = pos + 1 + node.content.size;
        return end < 0;
      });
      a.editor.view.dispatch(a.editor.state.tr.insertText(" ", end));
      const map = (window as unknown as { __gumplyLiveMap: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap;
      const done = () => { a.editor.destroy(); b.editor.destroy(); };
      return { a: a.editor, b: b.editor, map, done };
    }

    it("is merged into the page, the typed space kept, on both devices", async () => {
      const { a, b, map, done } = await typingSpace();
      try {
        await expect(map({ mode: "outside", pageId: "page.md", base: file(page), text: file(page.replace("Top line.", "Top line edited by another app.")), frontmatter })).resolves.toEqual({ mapped: true });
        const merged = "Top line edited by another app.\n\nMiddle line. a0 \n\nBottom line. b0";
        expect(readMarkdown(a)).toBe(merged);
        expect(readMarkdown(b)).toBe(merged);
      } finally {
        done();
      }
    });

    it("one that changes the typed line too still isn't merged: the page keeps its text", async () => {
      const { a, map, done } = await typingSpace();
      try {
        await expect(map({ mode: "outside", pageId: "page.md", base: file(page), text: file(page.replace("Middle line. a0", "Middle line. a0, edited")), frontmatter })).resolves.toEqual({ mapped: false });
        expect(readMarkdown(a)).toBe("Top line.\n\nMiddle line. a0 \n\nBottom line. b0");
      } finally {
        done();
      }
    });
  });

  it("hands on the version of exactly the outside bytes it mapped, after the edit is in, or main copied, and none otherwise", async () => {
    const hub = new Hub();
    const seen: Array<[string, string]> = [];
    const live = liveEditor("Alpha\n\nBeta typed", hub, "Laptop A", { onOutsideAccounted: (version) => seen.push([version, readMarkdown(editor)]) });
    const editor: Editor = live.editor;
    try {
      await until("A joined", () => hasJoined(live));
      const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<{ mapped: boolean }> }).__gumplyLiveMap!;
      const outside = { mode: "outside", pageId: "page.md", base: "Alpha\n\nBeta" };
      await expect(map({ ...outside, text: "Alpha outside\n\nBeta", version: "v2" })).resolves.toEqual({ mapped: true });
      expect(seen).toEqual([["v2", "Alpha outside\n\nBeta typed"]]);
      // It conflicts with the typing: not mapped, so the next save must still meet it.
      await expect(map({ ...outside, text: "Alpha\n\nBeta outside", version: "v3" })).resolves.toEqual({ mapped: false });
      expect(seen).toHaveLength(1);
      // Once main has put those bytes in a copy, it does, and the text stays the session's.
      await map({ mode: "copied", pageId: "other.md", version: "v3" });
      expect(seen).toHaveLength(1);
      await map({ mode: "copied", pageId: "page.md", version: "v3" });
      expect(seen[1]).toEqual(["v3", "Alpha outside\n\nBeta typed"]);
    } finally {
      editor.destroy();
    }
  });
});

describe("#4qkzg8zp: a page waiting for its room can be typed in, and never stays locked", () => {
  const roomOf = (text: string) => {
    const source = makeEditor(text);
    const room = prosemirrorToYDoc(source.state.doc, "prosemirror");
    source.destroy();
    return room;
  };
  /** Type at the end of the page's last paragraph. */
  const typeAtEnd = (editor: Editor, text: string) => {
    const end = editor.state.doc.content.size - 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end)));
    editor.view.dispatch(editor.state.tr.insertText(text));
  };
  const waitingPage = (content: string, open: LiveBridge["open"] = async () => ({ sessionId: "s", role: "bind" })) => {
    let listener: ((event: LiveEvent) => void) | null = null;
    const sent: Uint8Array[] = [];
    const closed: string[] = [];
    const waits: boolean[] = [];
    const unavailable: unknown[] = [];
    const onUnavailable = (event: Event) => unavailable.push((event as CustomEvent).detail);
    window.addEventListener("gumply:live-unavailable", onUnavailable);
    const bridge: LiveBridge = {
      open,
      update: (_path, update) => { sent.push(unb64(update)); },
      awareness: () => undefined,
      close: (path) => { closed.push(path); },
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor(content, [
      createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge, onWaiting: (waiting) => waits.push(waiting) }),
    ]);
    return {
      editor, sent, closed, waits, unavailable,
      emit: (event: LiveEvent) => listener?.(event),
      done: () => { editor.destroy(); window.removeEventListener("gumply:live-unavailable", onUnavailable); },
    };
  };
  /** The room as the other devices have it, after what this page sent. */
  const roomAfter = (room: Y.Doc, sent: Uint8Array[]) => {
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(room));
    for (const update of sent) Y.applyUpdate(copy, update);
    const json = yDocToProsemirrorJSON(copy, "prosemirror");
    copy.destroy();
    return JSON.stringify(json);
  };

  for (const [name, roomText, expected] of [
    ["the room holds the page's text", "Alpha\n\nBeta", ["Alpha", "Beta typed"]],
    ["the room changed another line", "Alpha peer\n\nBeta", ["Alpha peer", "Beta typed"]],
  ] as const) {
    it(`what is typed before the room's state comes is merged into it and sent (${name})`, async () => {
      const page = waitingPage("Alpha\n\nBeta");
      const room = roomOf(roomText);
      try {
        expect(page.editor.isEditable).toBe(true);
        await settle();
        typeAtEnd(page.editor, " ty");
        page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
        // The caret stays where the person was typing.
        page.editor.view.dispatch(page.editor.state.tr.insertText("ped"));
        page.emit({ event: "joined" });
        const text = readMarkdown(page.editor);
        expect(text).toBe(`${expected[0]}\n\n${expected[1]}`);
        expect(roomAfter(room, page.sent)).toContain("Beta typed");
        expect(roomAfter(room, page.sent)).toContain(expected[0]);
        expect(page.waits).toEqual([true, false]);
        expect(page.closed).toEqual([]);
        expect(page.unavailable).toEqual([]);
      } finally {
        page.done();
        room.destroy();
      }
    });
  }

  it("the room's state as a first update merges what was typed too", async () => {
    const page = waitingPage("Alpha\n\nBeta");
    const room = roomOf("Alpha\n\nBeta");
    try {
      await settle();
      typeAtEnd(page.editor, " typed");
      page.emit({ event: "joined" });
      page.emit({ event: "update", update: b64(Y.encodeStateAsUpdate(room)) });
      expect(readMarkdown(page.editor)).toBe("Alpha\n\nBeta typed");
      expect(roomAfter(room, page.sent)).toContain("Beta typed");
      expect(page.waits).toEqual([true, false]);
    } finally {
      page.done();
      room.destroy();
    }
  });

  it("typing that can't merge with the room leaves a normal page with the typed text; later room events change nothing", async () => {
    const page = waitingPage("Alpha\n\nBeta");
    const room = roomOf("Alpha\n\nBeta peer");
    try {
      await settle();
      typeAtEnd(page.editor, " mine");
      page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
      page.emit({ event: "joined" });
      page.emit({ event: "update", update: b64(Y.encodeStateAsUpdate(room)) });
      expect(readMarkdown(page.editor)).toBe("Alpha\n\nBeta mine");
      expect(page.editor.isEditable).toBe(true);
      expect(page.closed).toEqual(["p.md"]);
      expect(page.unavailable).toEqual([{ pageId: "p" }]);
      expect(page.waits).toEqual([true, false]);
      expect(page.sent).toEqual([]);
    } finally {
      page.done();
      room.destroy();
    }
  });

  it("with nothing typed, the room's text replaces the file's (the join compared it already)", async () => {
    const page = waitingPage("Alpha\n\nBeta");
    const room = roomOf("Alpha\n\nBeta peer");
    try {
      await settle();
      page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
      page.emit({ event: "joined" });
      expect(readMarkdown(page.editor)).toBe("Alpha\n\nBeta peer");
      expect(page.closed).toEqual([]);
    } finally {
      page.done();
      room.destroy();
    }
  });

  it("#m4xra6w8: an open waiting on start-up for more than 15 s still joins when the bridge answers", async () => {
    vi.useFakeTimers();
    let answer!: (value: { sessionId: string; role: "bind" }) => void;
    const page = waitingPage("Alpha", () => new Promise((resolve) => { answer = resolve; }));
    const room = roomOf("Alpha from the room");
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(page.unavailable).toEqual([]);
      expect(page.waits).toEqual([true]);
      answer({ sessionId: "s", role: "bind" });
      await vi.advanceTimersByTimeAsync(0);
      page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
      page.emit({ event: "joined" });
      expect(readMarkdown(page.editor)).toBe("Alpha from the room");
      expect(page.unavailable).toEqual([]);
      expect(page.waits).toEqual([true, false]);
      expect(page.closed).toEqual([]);
    } finally {
      page.done();
      room.destroy();
      vi.useRealTimers();
    }
  });

  it("#m4xra6w8: typing during a 20 s open is saved at about 15 s, and the late bind keeps both texts once", async () => {
    vi.useFakeTimers();
    let answer!: (value: { sessionId: string; role: "bind" }) => void;
    let listener: ((event: LiveEvent) => void) | null = null;
    const saves: string[] = [];
    const autosave = new Autosave({ save: async (value) => { saves.push(value); }, delay: 100 });
    autosave.reset("Alpha\n\nBeta");
    const bridge: LiveBridge = {
      open: () => new Promise((resolve) => { answer = resolve; }),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("Alpha\n\nBeta", [
      createLiveExtension({
        pageId: "p",
        path: "p.md",
        kind: "page",
        bridge,
        onWaiting: (waiting) => { if (waiting) autosave.hold(); else autosave.release(); },
      }),
    ]);
    editor.on("update", () => autosave.scheduleRead(() => readMarkdown(editor)));
    const room = roomOf("Alpha from the room\n\nBeta");
    try {
      await vi.advanceTimersByTimeAsync(10);
      typeAtEnd(editor, " typed");
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(200);
      expect(saves).toEqual(["Alpha\n\nBeta typed"]);
      expect(editor.isEditable).toBe(true);
      expect(editor.getText()).not.toContain("unavailable");
      await vi.advanceTimersByTimeAsync(5_000);
      answer({ sessionId: "s", role: "bind" });
      await vi.advanceTimersByTimeAsync(0);
      listener!({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
      listener!({ event: "joined" });
      expect(readMarkdown(editor)).toBe("Alpha from the room\n\nBeta typed");
      await vi.advanceTimersByTimeAsync(200);
      expect(saves.at(-1)).toBe("Alpha from the room\n\nBeta typed");
      expect(saves.at(-1)!.match(/typed/g)).toHaveLength(1);
    } finally {
      editor.destroy();
      room.destroy();
      vi.useRealTimers();
    }
  });

  it("#m4xra6w8: a room state that arrives before open resolves joins with no spurious give-up", async () => {
    vi.useFakeTimers();
    let answer!: (value: { sessionId: string; role: "bind" }) => void;
    const page = waitingPage("Alpha", () => new Promise((resolve) => { answer = resolve; }));
    const room = roomOf("Alpha from the room");
    try {
      await vi.advanceTimersByTimeAsync(100);
      page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
      page.emit({ event: "joined" });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(page.unavailable).toEqual([]);
      expect(page.waits).toEqual([true]);
      answer({ sessionId: "s", role: "bind" });
      await vi.advanceTimersByTimeAsync(0);
      expect(readMarkdown(page.editor)).toBe("Alpha from the room");
      expect(page.unavailable).toEqual([]);
      expect(page.waits).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(LIVE_WAIT_MS * 2);
      expect(page.unavailable).toEqual([]);
    } finally {
      page.done();
      room.destroy();
      vi.useRealTimers();
    }
  });

  it("an open that never answers ends in a normal page after the open wait; its late answer is closed", async () => {
    vi.useFakeTimers();
    let answer!: (value: { sessionId: string; role: "bind" }) => void;
    const page = waitingPage("Alpha", () => new Promise((resolve) => { answer = resolve; }));
    const room = roomOf("Alpha from the room");
    try {
      await vi.advanceTimersByTimeAsync(LIVE_OPEN_WAIT_MS - 1);
      expect(page.waits).toEqual([true]);
      typeAtEnd(page.editor, " typed");
      await vi.advanceTimersByTimeAsync(1);
      expect(page.waits).toEqual([true, false]);
      expect(page.editor.isEditable).toBe(true);
      // The open still waiting in main is ended.
      expect(page.closed).toEqual(["p.md"]);
      expect(page.unavailable).toEqual([{ pageId: "p" }]);
      answer({ sessionId: "s", role: "bind" });
      await vi.advanceTimersByTimeAsync(0);
      expect(page.closed).toEqual(["p.md", "p.md"]);
      page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
      page.emit({ event: "joined" });
      expect(readMarkdown(page.editor)).toBe("Alpha typed");
    } finally {
      page.done();
      room.destroy();
      vi.useRealTimers();
    }
  });

  it("typing that can't merge with a room that comes as a first update leaves a normal page too", async () => {
    const page = waitingPage("Alpha\n\nBeta");
    const room = roomOf("Alpha\n\nBeta peer");
    try {
      await settle();
      typeAtEnd(page.editor, " mine");
      page.emit({ event: "joined" });
      page.emit({ event: "update", update: b64(Y.encodeStateAsUpdate(room)) });
      expect(readMarkdown(page.editor)).toBe("Alpha\n\nBeta mine");
      expect(page.closed).toEqual(["p.md"]);
      expect(page.sent).toEqual([]);
    } finally {
      page.done();
      room.destroy();
    }
  });

  it("the 15 s count stops once the room's state is in", async () => {
    vi.useFakeTimers();
    const page = waitingPage("Alpha");
    const room = roomOf("Alpha");
    try {
      await vi.advanceTimersByTimeAsync(10);
      page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
      page.emit({ event: "joined" });
      await vi.advanceTimersByTimeAsync(LIVE_WAIT_MS * 2);
      expect(page.closed).toEqual([]);
      expect(page.unavailable).toEqual([]);
    } finally {
      page.done();
      room.destroy();
      vi.useRealTimers();
    }
  });

  describe("#n44wbb6y: a page that stops being live says why (a code only)", () => {
    const giveUpCodes = (warn: { mock: { calls: unknown[][] } }) =>
      warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith("[live] live_wait_gave_up"));

    it("joined, but the room's state never came: the 15 s give-up names that stage", async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha");
      try {
        await vi.advanceTimersByTimeAsync(10);
        page.emit({ event: "joined" });
        await vi.advanceTimersByTimeAsync(LIVE_WAIT_MS);
        expect(page.unavailable).toEqual([{ pageId: "p" }]);
        expect(giveUpCodes(warn)).toEqual(["[live] live_wait_gave_up:open=done:joined=1"]);
      } finally {
        page.done();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("the open never answered: the open wait ends and names that stage", async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha", () => new Promise(() => undefined));
      try {
        await vi.advanceTimersByTimeAsync(LIVE_WAIT_MS);
        expect(page.unavailable).toEqual([]);
        await vi.advanceTimersByTimeAsync(LIVE_OPEN_WAIT_MS - LIVE_WAIT_MS);
        expect(page.unavailable).toEqual([{ pageId: "p" }]);
        expect(giveUpCodes(warn)).toEqual(["[live] live_wait_gave_up:open=pending:joined=0"]);
      } finally {
        page.done();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("on the desktop, the give-up's code goes to main's log too", async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const commands: Array<[string, unknown]> = [];
      const host = window as unknown as { gumplySync?: unknown };
      host.gumplySync = {
        command: async (name: string, args: unknown) => {
          commands.push([name, args]);
          return { ok: true, result: name === "sync.state" ? { vaultId: "v", role: "edit" } : { ok: true } };
        },
      };
      const page = waitingPage("Alpha");
      try {
        await vi.advanceTimersByTimeAsync(10);
        page.emit({ event: "joined" });
        await vi.advanceTimersByTimeAsync(LIVE_WAIT_MS);
        expect(commands.filter(([name]) => name === "sync.live.log")).toEqual([
          ["sync.live.log", { code: "live_wait_gave_up:open=done:joined=1" }],
        ]);
      } finally {
        page.done();
        delete host.gumplySync;
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("an open that the server refuses logs its code as live_refused", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha", async () => ({ error: "vault_not_found", refused: true }));
      try {
        await settle();
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_refused:vault_not_found");
      } finally {
        page.done();
        warn.mockRestore();
      }
    });

    it("a refused join with a new server 4xx code is still named live_refused (no name list)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha", async () => ({ error: "brand_new_refusal", refused: true }));
      try {
        await settle();
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_refused:brand_new_refusal");
      } finally {
        page.done();
        warn.mockRestore();
      }
    });

    it("an open that is not a server refusal logs live_open_failed", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha", async () => ({ error: "offline" }));
      try {
        await settle();
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_open_failed:offline");
      } finally {
        page.done();
        warn.mockRestore();
      }
    });

    it("once the room's state is in, nothing is logged as given up", async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha");
      const room = roomOf("Alpha");
      try {
        await vi.advanceTimersByTimeAsync(10);
        page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
        page.emit({ event: "joined" });
        await vi.advanceTimersByTimeAsync(LIVE_WAIT_MS * 2);
        expect(giveUpCodes(warn)).toEqual([]);
      } finally {
        page.done();
        room.destroy();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  describe("#5tuxvscu: a page that couldn't open for want of a connection opens by itself once there is one", () => {
    /** A page whose opens answer from `answers` in turn; `ready()` is main saying live editing can open now. */
    const retryingPage = (content: string, answers: Array<{ error: string } | { sessionId: string; role: "seed" | "bind" }>, flushSaves: () => Promise<boolean> = async () => true) => {
      const opens: number[] = [];
      const times: number[] = [];
      const order: string[] = [];
      const readyListeners = new Set<() => void>();
      const sent: Uint8Array[] = [];
      const waits: boolean[] = [];
      const bridge: LiveBridge = {
        open: async () => { opens.push(opens.length); times.push(Date.now()); order.push("open"); return answers[Math.min(opens.length - 1, answers.length - 1)]!; },
        update: (_path, update) => { sent.push(unb64(update)); },
        awareness: () => undefined,
        close: () => undefined,
        subscribe: () => () => undefined,
        onReady: (listener) => { readyListeners.add(listener); return () => readyListeners.delete(listener); },
      };
      const editor = makeEditor(content, [
        createLiveExtension({ pageId: "r", path: "r.md", kind: "page", bridge, onWaiting: (waiting) => waits.push(waiting), flushSaves: async () => { order.push("flush"); return flushSaves(); } }),
      ]);
      return {
        editor, opens, times, order, sent, waits,
        listening: () => readyListeners.size,
        ready: () => { for (const listener of [...readyListeners]) listener(); },
        done: () => editor.destroy(),
      };
    };
    const fakeClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const tick = async (ms = 10) => { await vi.advanceTimersByTimeAsync(ms); };
    const focusEditor = (editor: Editor) => (editor as unknown as { emit(name: string): void }).emit("focus");

    for (const code of ["offline", "not_ready", "not_live"]) {
      it(`an open that failed with ${code} opens again when main is ready, and the page goes live`, async () => {
        fakeClock();
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const page = retryingPage("Alpha", [{ error: code }, { sessionId: "s2", role: "seed" }]);
        try {
          await tick();
          expect(page.opens).toHaveLength(1);
          expect(page.listening()).toBe(1);
          page.ready();
          await tick(RETRY_BACKOFF_MS);
          expect(page.opens).toHaveLength(2);
          // It opened the room with the page's text (seed), and is live now.
          expect(page.sent.length).toBeGreaterThan(0);
          expect(page.listening()).toBe(0);
          expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_reopen");
          expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_reopen_ok");
        } finally {
          page.done();
          warn.mockRestore();
          vi.useRealTimers();
        }
      });
    }

    it("a refusal that a connection won't change (another tab has it, the role) never reopens", async () => {
      const page = retryingPage("Alpha", [{ error: "live_elsewhere" }, { sessionId: "s2", role: "seed" }]);
      try {
        await settle();
        expect(page.listening()).toBe(0);
        page.ready();
        await settle();
        expect(page.opens).toHaveLength(1);
      } finally {
        page.done();
      }
    });

    it("what was typed meanwhile is saved first: the autosave is flushed before the open", async () => {
      fakeClock();
      const page = retryingPage("Alpha", [{ error: "offline" }, { sessionId: "s2", role: "bind" }]);
      try {
        await tick();
        typeAtEnd(page.editor, " typed while offline");
        page.ready();
        await tick(RETRY_BACKOFF_MS);
        expect(page.order).toEqual(["open", "flush", "open"]);
      } finally {
        page.done();
        vi.useRealTimers();
      }
    });

    it("a save that fails keeps the page as it is (no reopen), and a later ready tries again", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      let saves = 0;
      const page = retryingPage("Alpha", [{ error: "offline" }, { sessionId: "s2", role: "seed" }], async () => (saves += 1) > 1);
      try {
        await vi.advanceTimersByTimeAsync(10);
        page.ready();
        await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS);
        expect(page.opens).toHaveLength(1);
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_reopen_unsaved");
        expect(page.listening()).toBe(1);
        // Ready again inside the retry backoff waits for the interval, then opens.
        page.ready();
        await vi.advanceTimersByTimeAsync(10);
        expect(page.opens).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS);
        expect(page.opens).toHaveLength(2);
      } finally {
        page.done();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("a page closed while its open was still out never waits for ready", async () => {
      let answer!: (value: { error: string }) => void;
      const readyListeners = new Set<() => void>();
      const bridge: LiveBridge = {
        open: () => new Promise((resolve) => { answer = resolve; }),
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        subscribe: () => () => undefined,
        onReady: (listener) => { readyListeners.add(listener); return () => readyListeners.delete(listener); },
      };
      const editor = makeEditor("Alpha", [createLiveExtension({ pageId: "r", path: "r.md", kind: "page", bridge, flushSaves: async () => true })]);
      await settle();
      editor.destroy();
      answer({ error: "offline" });
      await settle();
      expect(readyListeners.size).toBe(0);
    });

    it("a page closed while its saves land before the reopen doesn't open", async () => {
      fakeClock();
      let saved!: (value: boolean) => void;
      const page = retryingPage("Alpha", [{ error: "offline" }, { sessionId: "s2", role: "seed" }], () => new Promise((resolve) => { saved = resolve; }));
      try {
        await tick();
        page.ready();
        await tick(RETRY_BACKOFF_MS);
        page.done();
        const waitsBefore = page.waits.length;
        saved(true);
        await tick();
        expect(page.opens).toHaveLength(1);
        // Nor does it wait for a room again.
        expect(page.waits.slice(waitsBefore)).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a page that gave up waiting (15 s) before its open failed doesn't reopen", async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      let answer!: (value: { error: string }) => void;
      const readyListeners = new Set<() => void>();
      const bridge: LiveBridge = {
        open: () => new Promise((resolve) => { answer = resolve; }),
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        subscribe: () => () => undefined,
        onReady: (listener) => { readyListeners.add(listener); return () => readyListeners.delete(listener); },
      };
      const editor = makeEditor("Alpha", [createLiveExtension({ pageId: "r", path: "r.md", kind: "page", bridge, flushSaves: async () => true })]);
      try {
        await vi.advanceTimersByTimeAsync(LIVE_OPEN_WAIT_MS);
        answer({ error: "offline" });
        await vi.advanceTimersByTimeAsync(0);
        expect(readyListeners.size).toBe(0);
      } finally {
        editor.destroy();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("#icrzufn7: the next edit reopens a page whose open failed, without waiting for ready", async () => {
      fakeClock();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = retryingPage("Alpha", [{ error: "offline" }, { sessionId: "s2", role: "seed" }]);
      try {
        await tick();
        expect(page.opens).toHaveLength(1);
        typeAtEnd(page.editor, " typed");
        await tick(RETRY_BACKOFF_MS);
        expect(page.opens).toHaveLength(2);
        expect(page.order).toEqual(["open", "flush", "open"]);
        expect(readMarkdown(page.editor)).toBe("Alpha typed");
        const logs = warn.mock.calls.map((call) => String(call[0]));
        expect(logs).toContain("[live] live_reopen");
        expect(logs).toContain("[live] live_reopen_ok");
      } finally {
        page.done();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("#icrzufn7: the next focus reopens a page whose open failed", async () => {
      fakeClock();
      const page = retryingPage("Alpha", [{ error: "not_ready" }, { sessionId: "s2", role: "seed" }]);
      try {
        await tick();
        expect(page.opens).toHaveLength(1);
        focusEditor(page.editor);
        await tick(RETRY_BACKOFF_MS);
        expect(page.opens).toHaveLength(2);
        expect(page.order).toEqual(["open", "flush", "open"]);
      } finally {
        page.done();
        vi.useRealTimers();
      }
    });

    it("#icrzufn7: several edits while offline make one retry; connecting replaces and restores unavailable", async () => {
      fakeClock();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const unavailable: unknown[] = [];
      const onUnavailable = (event: Event) => unavailable.push((event as CustomEvent).detail);
      window.addEventListener("gumply:live-unavailable", onUnavailable);
      const page = retryingPage("Alpha", [{ error: "offline" }, { error: "offline" }, { sessionId: "s3", role: "seed" }]);
      try {
        await tick();
        expect(unavailable).toEqual([{ pageId: "r" }]);
        // The first edit retries after the backoff; later edits and focus wait for ready.
        typeAtEnd(page.editor, " one");
        await tick(RETRY_BACKOFF_MS);
        typeAtEnd(page.editor, " two");
        await tick();
        typeAtEnd(page.editor, " three");
        await tick();
        focusEditor(page.editor);
        await tick();
        expect(page.opens).toHaveLength(2);
        expect(page.order).toEqual(["open", "flush", "open"]);
        expect(unavailable).toEqual([{ pageId: "r" }, { pageId: "r" }]);
        expect(readMarkdown(page.editor)).toBe("Alpha one two three");
      } finally {
        window.removeEventListener("gumply:live-unavailable", onUnavailable);
        page.done();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("#icrzufn7: not_live retries only on ready; an edit or focus neither flushes nor opens", async () => {
      fakeClock();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = retryingPage("Alpha", [{ error: "not_live" }, { sessionId: "s2", role: "seed" }]);
      try {
        await tick();
        expect(page.opens).toHaveLength(1);
        typeAtEnd(page.editor, " typed");
        focusEditor(page.editor);
        await tick();
        expect(page.opens).toHaveLength(1);
        expect(page.order).toEqual(["open"]);
        expect(page.listening()).toBe(1);
        page.ready();
        await tick(RETRY_BACKOFF_MS);
        expect(page.opens).toHaveLength(2);
        expect(page.order).toEqual(["open", "flush", "open"]);
        expect(readMarkdown(page.editor)).toBe("Alpha typed");
      } finally {
        page.done();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("#icrzufn7: a failed retry logs its outcome and waits for another trigger", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = retryingPage("Alpha", [{ error: "offline" }, { error: "offline" }, { sessionId: "s3", role: "seed" }]);
      try {
        await vi.advanceTimersByTimeAsync(10);
        page.ready();
        await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS);
        expect(page.opens).toHaveLength(2);
        const logs = warn.mock.calls.map((call) => String(call[0]));
        expect(logs).toContain("[live] live_reopen_failed:offline");
        expect(page.listening()).toBe(1);
        page.ready();
        await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS);
        expect(page.opens).toHaveLength(3);
      } finally {
        page.done();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("#icrzufn7 regression: window focus after a normal ended does not reopen; editor focus does", async () => {
      fakeClock();
      let listener: ((event: LiveEvent) => void) | null = null;
      const opens: number[] = [];
      const bridge: LiveBridge = {
        open: async () => ({ sessionId: `s${opens.push(opens.length)}`, role: "seed" }),
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
        onReady: () => () => undefined,
      };
      const editor = makeEditor("Alpha", [
        createLiveExtension({ pageId: "r", path: "r.md", kind: "page", bridge, flushSaves: async () => true }),
      ]);
      try {
        await tick();
        expect(opens).toHaveLength(1);
        listener!({ event: "ended" });
        await tick();
        // Activating the app window must not reopen a room over A's end commit.
        window.dispatchEvent(new window.Event("focus"));
        await tick(RETRY_BACKOFF_MS);
        expect(opens).toHaveLength(1);
        // A non-document transaction (such as setEditable on the trailing closed event) is not an edit.
        editor.view.dispatch(editor.state.tr.setMeta("live-test", true));
        await tick(RETRY_BACKOFF_MS);
        expect(opens).toHaveLength(1);
        // Clicking/focusing the editor is the page-level trigger and still rejoins.
        focusEditor(editor);
        await tick(RETRY_BACKOFF_MS);
        expect(opens).toHaveLength(2);
      } finally {
        editor.destroy();
        vi.useRealTimers();
      }
    });

    it("#89eck9ze: ended + A's end commit changes a property on disk + B types within 1 s -> file keeps both, no conflict copy, no stale re-seed", async () => {
      fakeClock();
      let listener: ((event: LiveEvent) => void) | null = null;
      const disk = { tags: [] as string[], body: "Alpha" };
      let shown = { tags: [] as string[], body: "Alpha" };
      let dirty = false;
      let conflicts = 0;
      let opens = 0;
      let refreshCalls = 0;
      const openedWithTags: string[] = [];
      let editor!: Editor;
      let seeded = new Y.Doc();
      const bridge: LiveBridge = {
        open: async () => { opens += 1; openedWithTags.push(shown.tags.join(",")); return { sessionId: `s${opens}`, role: "seed" }; },
        update: (_path, update) => { Y.applyUpdate(seeded, unb64(update)); },
        awareness: () => undefined,
        close: () => undefined,
        subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
        onReady: () => () => undefined,
      };
      const make = (body: string) => {
        const instance = makeEditor(body, [
          createLiveExtension({
            pageId: "r",
            path: "r.md",
            kind: "page",
            bridge,
            // Autosave saves the body; the server keeps the file's properties (A's tag).
            flushSaves: async () => {
              disk.body = readMarkdown(instance);
              shown = { tags: [...disk.tags], body: disk.body };
              dirty = false;
              return true;
            },
            // The host sees disk is newer: with B's typing pending it adopts the newer disk version
            // (so the save merges with A's property, no reload); otherwise it would reload/remount.
            refreshBeforeReopen: async () => {
              refreshCalls += 1;
              if (disk.tags.join() === shown.tags.join()) return true;
              if (!dirty) return false;
              shown = { tags: [...disk.tags], body: shown.body };
              return true;
            },
          }),
        ]);
        instance.on("update", ({ transaction }) => { if (transaction.docChanged) dirty = true; });
        return instance;
      };
      editor = make("Alpha");
      try {
        await tick();
        expect(opens).toBe(1);
        listener!({ event: "ended" });
        await tick();
        // A's end commit landed on disk: a new property, body still the old text.
        disk.tags = ["new"];
        // B types within 1 s of the room ending.
        await tick(100);
        editor.commands.insertContentAt(editor.state.doc.content.size - 1, " typed");
        await tick(RETRY_BACKOFF_MS);
        await tick();
        // B's save ran from A's disk version: B's text saved, A's tag kept, no conflict copy.
        expect(disk).toEqual({ tags: ["new"], body: "Alpha typed" });
        expect(shown).toEqual({ tags: ["new"], body: "Alpha typed" });
        expect(refreshCalls).toBeGreaterThanOrEqual(1);
        expect(conflicts).toBe(0);
        // The reopened room seeded the fresh state (the second open saw the new property), and
        // the page's document is not the stale copy.
        expect(opens).toBe(2);
        expect(openedWithTags).toEqual(["", "new"]);
        expect(JSON.stringify(yDocToProsemirrorJSON(seeded, "prosemirror"))).toContain("Alpha typed");
      } finally {
        editor.destroy();
        vi.useRealTimers();
      }
    });

    it("#hsy5b3qi: ended + dirty + newer disk backs off refresh to once per 5 s and never reopens while dirty", async () => {
      fakeClock();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      let listener: ((event: LiveEvent) => void) | null = null;
      let opens = 0;
      let refreshCalls = 0;
      let dirty = false;
      const bridge: LiveBridge = {
        open: async () => ({ sessionId: `s${++opens}`, role: "seed" }),
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
        onReady: () => () => undefined,
      };
      const editor = makeEditor("Alpha", [
        createLiveExtension({
          pageId: "r",
          path: "r.md",
          kind: "page",
          bridge,
          flushSaves: async () => { dirty = false; return true; },
          refreshBeforeReopen: async () => { refreshCalls += 1; return !dirty; },
        }),
      ]);
      editor.on("update", ({ transaction }) => { if (transaction.docChanged) dirty = true; });
      try {
        await tick();
        expect(opens).toBe(1);
        listener!({ event: "ended" });
        await tick();
        // Several edits and a focus within the first 5 s coalesce into one refresh.
        typeAtEnd(editor, " one");
        await tick();
        expect(refreshCalls).toBe(1);
        typeAtEnd(editor, " two");
        await tick(100);
        typeAtEnd(editor, " three");
        await tick(100);
        focusEditor(editor);
        await tick();
        expect(refreshCalls).toBe(1);
        expect(opens).toBe(1);
        // Still dirty at the next 5 s slot: one more refresh, still no reopen.
        await tick(RETRY_BACKOFF_MS - 200);
        expect(refreshCalls).toBe(2);
        expect(opens).toBe(1);
        const logs = warn.mock.calls.map((call) => String(call[0]));
        expect(logs.filter((line) => line.startsWith("[live] live_reopen_wait_refresh"))).toHaveLength(2);
        expect(logs.some((line) => line === "[live] live_reopen")).toBe(false);
        // Once clean, the next 5 s slot reopens and logs live_reopen_ok.
        dirty = false;
        focusEditor(editor);
        await tick(RETRY_BACKOFF_MS);
        await tick();
        expect(opens).toBe(2);
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_reopen_ok");
      } finally {
        editor.destroy();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("#icrzufn7: after its room ended, the page rejoins on the next edit", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      let listener: ((event: LiveEvent) => void) | null = null;
      const opens: number[] = [];
      const sent: Uint8Array[] = [];
      const closed: string[] = [];
      const bridge: LiveBridge = {
        open: async () => ({ sessionId: `s${opens.push(opens.length)}`, role: "seed" }),
        update: (_path, update) => { sent.push(unb64(update)); },
        awareness: () => undefined,
        close: (path) => { closed.push(path); },
        subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
        onReady: () => () => undefined,
      };
      const editor = makeEditor("Alpha", [
        createLiveExtension({ pageId: "r", path: "r.md", kind: "page", bridge, flushSaves: async () => true }),
      ]);
      try {
        await settle();
        expect(opens).toHaveLength(1);
        listener!({ event: "ended" });
        await settle();
        expect(closed).toEqual(["r.md"]);
        expect(editor.getText().trim()).toBe("Alpha");
        typeAtEnd(editor, " typed");
        await settle();
        await settle();
        expect(opens).toHaveLength(2);
        expect(sent.length).toBeGreaterThan(0);
        expect(readMarkdown(editor)).toBe("Alpha typed");
        const logs = warn.mock.calls.map((call) => String(call[0]));
        expect(logs).toContain("[live] live_reopen");
        expect(logs).toContain("[live] live_reopen_ok");
      } finally {
        editor.destroy();
        warn.mockRestore();
      }
    });

    it("#icrzufn7: retry starts connecting at once and hides unavailable; a failed retry brings it back", async () => {
      fakeClock();
      const events: string[] = [];
      const onState = (event: Event) => {
        const detail = (event as CustomEvent<{ pageId?: string; active?: boolean; connecting?: boolean }>).detail;
        if (detail?.pageId === "r") events.push(detail.connecting ? "connecting" : detail.active ? "active" : "idle");
      };
      const onUnavailable = (event: Event) => {
        if ((event as CustomEvent<{ pageId?: string }>).detail?.pageId === "r") events.push("unavailable");
      };
      window.addEventListener("gumply:live-page-state", onState);
      window.addEventListener("gumply:live-unavailable", onUnavailable);
      const page = retryingPage("Alpha", [{ error: "offline" }, { error: "offline" }]);
      try {
        await tick();
        events.length = 0;
        typeAtEnd(page.editor, " one");
        await tick(RETRY_BACKOFF_MS);
        expect(events[0]).toBe("connecting");
        expect(events.at(-1)).toBe("unavailable");
        expect(events).not.toContain("active");
      } finally {
        window.removeEventListener("gumply:live-page-state", onState);
        window.removeEventListener("gumply:live-unavailable", onUnavailable);
        page.done();
        vi.useRealTimers();
      }
    });

    it("#icrzufn7: a room ending while its bind wait is armed clears the old 15 s timer; the next edit rejoins cleanly", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const unavailable: unknown[] = [];
      const onUnavailable = (event: Event) => unavailable.push((event as CustomEvent).detail);
      window.addEventListener("gumply:live-unavailable", onUnavailable);
      let listener: ((event: LiveEvent) => void) | null = null;
      const opens: number[] = [];
      const closed: string[] = [];
      const bridge: LiveBridge = {
        open: async () => ({ sessionId: `s${opens.push(opens.length)}`, role: opens.length === 1 ? "bind" : "seed" }),
        update: () => undefined,
        awareness: () => undefined,
        close: (path) => { closed.push(path); },
        subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
        onReady: () => () => undefined,
      };
      const editor = makeEditor("Alpha", [
        createLiveExtension({ pageId: "r", path: "r.md", kind: "page", bridge, flushSaves: async () => true }),
      ]);
      try {
        await vi.advanceTimersByTimeAsync(10);
        expect(opens).toHaveLength(1);
        listener!({ event: "joined" });
        await vi.advanceTimersByTimeAsync(5_000);
        listener!({ event: "ended" });
        await vi.advanceTimersByTimeAsync(0);
        expect(closed).toEqual(["r.md"]);
        editor.commands.insertContentAt(editor.state.doc.content.size - 1, " typed");
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(0);
        expect(opens).toHaveLength(2);
        expect(readMarkdown(editor)).toBe("Alpha typed");
        // Past where the first bind's 15 s timer would have fired: no give-up, no unavailable.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(unavailable).toEqual([]);
        expect(warn.mock.calls.map((call) => String(call[0])).some((line) => line.startsWith("[live] live_wait_gave_up"))).toBe(false);
        expect(readMarkdown(editor)).toBe("Alpha typed");
      } finally {
        editor.destroy();
        window.removeEventListener("gumply:live-unavailable", onUnavailable);
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("#icrzufn7: a burst of ready/edit/focus within 60 s gives at most 5 opens, at least 5 s apart; reopening resets", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = retryingPage("Alpha", [{ error: "offline" }]);
      try {
        await vi.advanceTimersByTimeAsync(10);
        expect(page.opens).toHaveLength(1);
        // Burst ready events, focus and edits across 60 s while every open fails.
        for (let i = 0; i < 12; i += 1) {
          page.ready();
          focusEditor(page.editor);
          page.editor.commands.insertContent("x");
          await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS);
        }
        expect(RETRY_MAX_ATTEMPTS).toBe(5);
        expect(page.opens).toHaveLength(5);
        for (let i = 1; i < page.times.length; i += 1) {
          expect(page.times[i]! - page.times[i - 1]!).toBeGreaterThanOrEqual(RETRY_BACKOFF_MS);
        }
        // Capped: further triggers (even past 60 s) do nothing until the page is reopened.
        page.ready();
        focusEditor(page.editor);
        page.editor.commands.insertContent("y");
        await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS * 4);
        expect(page.opens).toHaveLength(5);
        for (let i = 0; i < 6; i += 1) {
          page.ready();
          focusEditor(page.editor);
          page.editor.commands.insertContent("z");
          await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS);
        }
        expect(page.opens).toHaveLength(5);
        // Reopening the page starts a fresh attempt count.
        const reopened = retryingPage("Alpha", [{ error: "offline" }]);
        try {
          await vi.advanceTimersByTimeAsync(10);
          expect(reopened.opens).toHaveLength(1);
        } finally {
          reopened.done();
        }
      } finally {
        page.done();
        warn.mockRestore();
        vi.useRealTimers();
      }
    });

    it("#vg7dsqx9 / #icrzufn7: a full-room refusal never arms a retry; edit, focus and ready do not open", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      let listener: ((event: LiveEvent) => void) | null = null;
      const readyListeners = new Set<() => void>();
      let opens = 0;
      let flushes = 0;
      const unavailable: unknown[] = [];
      const onUnavailable = (event: Event) => unavailable.push((event as CustomEvent).detail);
      window.addEventListener("gumply:live-unavailable", onUnavailable);
      const bridge: LiveBridge = {
        open: async () => { opens += 1; return { sessionId: "s1", role: "seed" }; },
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
        onReady: (next) => { readyListeners.add(next); return () => readyListeners.delete(next); },
      };
      const editor = makeEditor("Alpha", [
        createLiveExtension({ pageId: "r", path: "r.md", kind: "page", bridge, flushSaves: async () => { flushes += 1; return true; } }),
      ]);
      try {
        await settle();
        expect(opens).toBe(1);
        listener!({ event: "ended", reason: "refused", code: "live_session_full" });
        await settle();
        expect(unavailable).toContainEqual({ pageId: "r", code: "live_session_full" });
        expect(readyListeners.size).toBe(0);
        editor.commands.insertContentAt(editor.state.doc.content.size - 1, " typed");
        focusEditor(editor);
        for (const next of readyListeners) next();
        await settle();
        expect(opens).toBe(1);
        expect(flushes).toBe(0);
      } finally {
        editor.destroy();
        window.removeEventListener("gumply:live-unavailable", onUnavailable);
        warn.mockRestore();
      }
    });

    it("#thnjp9wv / #icrzufn7: an owner page whose open fails offline before the socket is ready rejoins on ready", async () => {
      fakeClock();
      let listener: ((event: LiveEvent) => void) | null = null;
      const answers: Array<{ error: string } | { sessionId: string; role: "seed" | "bind" }> = [{ error: "offline" }, { sessionId: "s2", role: "bind" }];
      let opened = 0;
      const bridge: LiveBridge = {
        open: async () => { opened += 1; return answers[Math.min(opened - 1, answers.length - 1)]!; },
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
        onReady: (next) => { readyListeners.add(next); return () => readyListeners.delete(next); },
      };
      const readyListeners = new Set<() => void>();
      const editor = makeEditor("Owner text", [createLiveExtension({ pageId: "r", path: "r.md", kind: "page", bridge, flushSaves: async () => true })]);
      const room = roomOf("Owner text and peer");
      try {
        await tick();
        expect(opened).toBe(1);
        for (const next of [...readyListeners]) next();
        await tick(RETRY_BACKOFF_MS);
        expect(opened).toBe(2);
        expect(listener).not.toBeNull();
        listener!({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
        listener!({ event: "joined" });
        expect(readMarkdown(editor)).toBe("Owner text and peer");
      } finally {
        editor.destroy();
        room.destroy();
        vi.useRealTimers();
      }
    });

    it("ready twice opens once; a page closed before it doesn't open at all", async () => {
      fakeClock();
      const page = retryingPage("Alpha", [{ error: "offline" }, { sessionId: "s2", role: "seed" }]);
      try {
        await tick();
        page.ready();
        page.ready();
        await tick(RETRY_BACKOFF_MS);
        expect(page.opens).toHaveLength(2);
      } finally {
        page.done();
      }
      const closed = retryingPage("Alpha", [{ error: "offline" }, { sessionId: "s2", role: "seed" }]);
      await tick();
      closed.done();
      expect(closed.listening()).toBe(0);
      closed.ready();
      await tick(RETRY_BACKOFF_MS);
      expect(closed.opens).toHaveLength(1);
      vi.useRealTimers();
    });
  });

  it("with no connection the page is a normal one at once, and says so", async () => {
    const page = waitingPage("Alpha", async () => ({ error: "offline" }));
    try {
      typeAtEnd(page.editor, " typed");
      await settle();
      expect(page.editor.isEditable).toBe(true);
      expect(page.waits).toEqual([true, false]);
      expect(page.unavailable).toEqual([{ pageId: "p" }]);
      expect(readMarkdown(page.editor)).toBe("Alpha typed");
      expect(page.closed).toEqual([]);
    } finally {
      page.done();
    }
  });

  it("#rwxt36fx: a plain local or signed-out vault stays quiet with no live unavailable note", async () => {
    const host = window as unknown as { gumplySync?: unknown };
    let opened = false;
    for (const phase of ["needs-setup", "signed-out", "ready"] as const) {
      host.gumplySync = {
        command: async (name: string) => name === "sync.state"
          ? { ok: true, result: { phase, accountId: "a", deviceId: "d", deviceName: "Firefox" } }
          : { ok: true, result: { sessionId: "s", role: "bind" } },
      };
      const page = waitingPage("Alpha", async () => { opened = true; return { sessionId: "s", role: "bind" }; });
      try {
        await settle();
        expect(page.editor.isEditable).toBe(true);
        expect(page.unavailable).toEqual([]);
        expect(opened).toBe(false);
      } finally {
        page.done();
      }
    }
    delete host.gumplySync;
  });

  it("#rwxt36fx: an open that fails for another reason also says live is unavailable", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const page = waitingPage("Alpha", async () => ({ error: "not_ready" }));
    try {
      await settle();
      expect(page.editor.isEditable).toBe(true);
      expect(page.unavailable).toEqual([{ pageId: "p" }]);
    } finally {
      page.done();
      warn.mockRestore();
    }
  });

  it("closing a page whose open still waits ends that open", async () => {
    const page = waitingPage("Alpha", () => new Promise(() => undefined));
    await settle();
    page.done();
    expect(page.closed).toEqual(["p.md"]);
    expect(page.waits).toEqual([true, false]);
  });

  it("a seeding page keeps what was typed while it waited: it's the room's first text", async () => {
    let answer!: (value: { sessionId: string; role: "seed" }) => void;
    const page = waitingPage("Alpha", () => new Promise((resolve) => { answer = resolve; }));
    try {
      await settle();
      typeAtEnd(page.editor, " typed");
      answer({ sessionId: "s", role: "seed" });
      await settle();
      const room = new Y.Doc();
      for (const update of page.sent) Y.applyUpdate(room, update);
      expect(JSON.stringify(yDocToProsemirrorJSON(room, "prosemirror"))).toContain("Alpha typed");
      room.destroy();
      expect(page.waits).toEqual([true, false]);
    } finally {
      page.done();
    }
  });

  describe("#3x9jnvwb: whitespace typed while waiting is kept exactly", () => {
    /** Each textblock's text, in order: what the person sees, whitespace included. */
    const blocks = (doc: import("@tiptap/pm/model").Node) => {
      const out: string[] = [];
      doc.descendants((node) => { if (node.isTextblock) { out.push(node.textContent); return false; } return true; });
      return out;
    };
    const roomBlocks = (editor: Editor, room: Y.Doc, sent: Uint8Array[]) => {
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(room));
      for (const update of sent) Y.applyUpdate(copy, update);
      const node = editor.schema.nodeFromJSON(yDocToProsemirrorJSON(copy, "prosemirror"));
      copy.destroy();
      return blocks(node);
    };
    const caretAtEnd = (editor: Editor) => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    };
    const caretAtStartOfLast = (editor: Editor) => {
      const end = TextSelection.atEnd(editor.state.doc).$from;
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end.start())));
    };
    const type = (editor: Editor, text: string) => editor.view.dispatch(editor.state.tr.insertText(text));

    for (const [name, content, where, typed, expected] of [
      ["a space at the end of the last paragraph", "Alpha\n\nBeta", "end", " ", ["Alpha", "Beta x"]],
      ["several spaces at the end", "Alpha\n\nBeta", "end", "   ", ["Alpha", "Beta   x"]],
      ["a tab at the end", "Alpha\n\nBeta", "end", "\t", ["Alpha", "Beta\tx"]],
      ["a space at the end of a list item", "- one\n- two", "end", " ", ["one", "two x"]],
      ["a space at the end of a heading", "Alpha\n\n# Title", "end", " ", ["Alpha", "Title x"]],
      ["a space after bold text", "Alpha **bold**", "end", " ", ["Alpha bold x"]],
      ["a space at the start of a paragraph", "Alpha\n\nBeta", "start", " ", ["Alpha", " xBeta"]],
    ] as const) {
      it(`${name}: the page and the room have exactly what was typed`, async () => {
        const page = waitingPage(content);
        const room = roomOf(content);
        try {
          await settle();
          if (where === "end") caretAtEnd(page.editor);
          else caretAtStartOfLast(page.editor);
          type(page.editor, typed);
          page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
          // The person goes on typing at the caret, now live.
          type(page.editor, "x");
          // The contract with the session (#ibh3fiyu): nothing typed in the wait is sent before `joined`.
          expect(page.sent).toEqual([]);
          page.emit({ event: "joined" });
          expect(blocks(page.editor.state.doc)).toEqual(expected);
          expect(roomBlocks(page.editor, room, page.sent)).toEqual(expected);
          expect(page.unavailable).toEqual([]);
          expect(page.closed).toEqual([]);
        } finally {
          page.done();
          room.destroy();
        }
      });
    }

    const caretAtEndOf = (editor: Editor, index: number) => {
      let pos = -1;
      editor.state.doc.forEach((node, offset, i) => { if (i === index) pos = offset + node.nodeSize - 1; });
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
    };

    // #ifm8nta3: the person's changed blocks go into the room's document as they are, so whitespace
    // typed while waiting stays live next to the other device's edit elsewhere.
    for (const [name, content, roomText, where, typed, expected] of [
      ["a space at the end, the room changed another line", "Alpha\n\nBeta", "Alpha peer\n\nBeta", "end", " ", ["Alpha peer", "Beta x"]],
      ["\" gamma \" at the end, the room changed another line", "Alpha\n\nBeta", "Alpha peer\n\nBeta", "end", " gamma ", ["Alpha peer", "Beta gamma x"]],
      ["\" gamma\" at the end, the room changed another line", "Alpha\n\nBeta", "Alpha peer\n\nBeta", "end", " gamma", ["Alpha peer", "Beta gammax"]],
      ["a space at the start of a paragraph, the room changed another line", "Alpha\n\nBeta", "Alpha peer\n\nBeta", "start", " ", ["Alpha peer", " xBeta"]],
      ["a space at the end, the room added a paragraph at the top", "Alpha\n\nBeta", "Zed\n\nAlpha\n\nBeta", "end", " ", ["Zed", "Alpha", "Beta x"]],
      ["a space at the end of a heading, the room changed the line below", "# Title\n\nBeta", "# Title\n\nBeta peer", "first", " ", ["Title x", "Beta peer"]],
      ["a tab at the end of a list, the room changed the paragraph above", "Alpha\n\n- one\n- two", "Alpha peer\n\n- one\n- two", "end", "\t", ["Alpha peer", "one", "two\tx"]],
    ] as const) {
      it(`${name}: stays live, with exactly what was typed on both sides`, async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const page = waitingPage(content);
        const room = roomOf(roomText);
        try {
          await settle();
          if (where === "end") caretAtEnd(page.editor);
          else if (where === "first") caretAtEndOf(page.editor, 0);
          else caretAtStartOfLast(page.editor);
          type(page.editor, typed);
          page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
          type(page.editor, "x");
          expect(page.sent).toEqual([]);
          page.emit({ event: "joined" });
          expect(blocks(page.editor.state.doc)).toEqual(expected);
          expect(roomBlocks(page.editor, room, page.sent)).toEqual(expected);
          expect(page.unavailable).toEqual([]);
          expect(page.closed).toEqual([]);
          expect(warn.mock.calls.map((call) => String(call[0]))).not.toContain("[live] live_typed_unmerged");
        } finally {
          warn.mockRestore();
          page.done();
          room.destroy();
        }
      });
    }

    it("spaces typed in two places around the room's edit: a normal page with the person's text, the app says so", async () => {
      // The person's changes span the room's: no block run to put in, and markdown read back loses
      // the spaces. Never a space dropped: the page leaves live editing (keepsTyped).
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha\n\nBeta\n\nGamma");
      const room = roomOf("Alpha\n\nBeta peer\n\nGamma");
      try {
        await settle();
        caretAtEndOf(page.editor, 0);
        type(page.editor, " ");
        caretAtEnd(page.editor);
        type(page.editor, " ");
        page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
        page.emit({ event: "joined" });
        expect(blocks(page.editor.state.doc)).toEqual(["Alpha ", "Beta", "Gamma "]);
        expect(page.unavailable).toEqual([{ pageId: "p" }]);
        expect(page.sent).toEqual([]);
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_typed_unmerged");
      } finally {
        warn.mockRestore();
        page.done();
        room.destroy();
      }
    });

    it("words typed in two places around the room's edit: read back from markdown, and still live", async () => {
      // No single block run to put in; without whitespace at a block's edge the markdown read back
      // is exact, so the page stays live.
      const page = waitingPage("Alpha\n\nBeta\n\nGamma");
      const room = roomOf("Alpha\n\nBeta peer\n\nGamma");
      try {
        await settle();
        caretAtEndOf(page.editor, 0);
        type(page.editor, " one");
        caretAtEnd(page.editor);
        type(page.editor, " two");
        page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
        page.emit({ event: "joined" });
        const expected = ["Alpha one", "Beta peer", "Gamma two"];
        expect(blocks(page.editor.state.doc)).toEqual(expected);
        expect(roomBlocks(page.editor, room, page.sent)).toEqual(expected);
        expect(page.unavailable).toEqual([]);
      } finally {
        page.done();
        room.destroy();
      }
    });

    it("spaces typed at the start of two paragraphs around the room's edit: never read away, the page leaves live editing", async () => {
      // No block run to put in, so the merge is read back from markdown: that keeps each block's
      // source (" Alpha") while its text loses the space, so the markdown looks right. Only the
      // check of the person's blocks (keepsTyped) sees it.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha\n\nBeta\n\nGamma");
      const room = roomOf("Alpha\n\nBeta peer\n\nGamma");
      const startOf = (index: number) => {
        let pos = -1;
        page.editor.state.doc.forEach((node, offset, i) => { if (i === index) pos = offset + 1; });
        page.editor.view.dispatch(page.editor.state.tr.setSelection(TextSelection.create(page.editor.state.doc, pos)));
      };
      try {
        await settle();
        startOf(0);
        type(page.editor, " ");
        startOf(2);
        type(page.editor, " ");
        page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
        page.emit({ event: "joined" });
        expect(blocks(page.editor.state.doc)).toEqual([" Alpha", "Beta", " Gamma"]);
        expect(page.unavailable).toEqual([{ pageId: "p" }]);
        expect(page.sent).toEqual([]);
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_typed_unmerged");
      } finally {
        warn.mockRestore();
        page.done();
        room.destroy();
      }
    });

    it("a space at the end of the last line while the room added a paragraph after it: a normal page, the app says so", async () => {
      // The end-of-page whitespace merge (#3x9jnvwb) can't place a tail that is no longer last.
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha\n\nBeta");
      const room = roomOf("Alpha\n\nBeta\n\nZed");
      try {
        await settle();
        caretAtEnd(page.editor);
        type(page.editor, " ");
        page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
        page.emit({ event: "joined" });
        expect(blocks(page.editor.state.doc)).toEqual(["Alpha", "Beta "]);
        expect(page.unavailable).toEqual([{ pageId: "p" }]);
        expect(page.sent).toEqual([]);
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_typed_unmerged");
      } finally {
        warn.mockRestore();
        page.done();
        room.destroy();
      }
    });

    it("a space typed at the end of a line the room changed too: a normal page with the person's text, the app says so, and a code is logged", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const page = waitingPage("Alpha\n\nBeta");
      const room = roomOf("Alpha\n\nBeta peer");
      try {
        await settle();
        caretAtEnd(page.editor);
        type(page.editor, " ");
        page.emit({ event: "reset", update: b64(Y.encodeStateAsUpdate(room)) });
        type(page.editor, "x");
        page.emit({ event: "joined" });
        expect(blocks(page.editor.state.doc)).toEqual(["Alpha", "Beta x"]);
        expect(page.unavailable).toEqual([{ pageId: "p" }]);
        expect(page.closed).toEqual(["p.md"]);
        expect(page.sent).toEqual([]);
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain("[live] live_typed_unmerged");
      } finally {
        warn.mockRestore();
        page.done();
        room.destroy();
      }
    });
  });
});

describe("#4qkzg8zp: with live editing off, a page is never locked and never waits", () => {
  it("not_live: editable throughout, no note, saves held only until the refusal", async () => {
    setupDom();
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async (name: string) => name === "sync.live.open"
        ? { ok: false, error: "not_live" }
        : { ok: true, result: { phase: "ready", vaultId: "v", role: "owner", deviceName: "Laptop" } },
    };
    const waits: boolean[] = [];
    const unavailable: unknown[] = [];
    const onUnavailable = (event: Event) => unavailable.push((event as CustomEvent).detail);
    window.addEventListener("gumply:live-unavailable", onUnavailable);
    const { windowLiveBridge } = await import("../src/editor/live/live-extension.js");
    const editor = makeEditor("Alpha", [createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge: windowLiveBridge(), onWaiting: (waiting) => waits.push(waiting) })]);
    const editable: boolean[] = [editor.isEditable];
    try {
      for (let i = 0; i < 5; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        editable.push(editor.isEditable);
      }
      await settle();
      expect(editable.every(Boolean)).toBe(true);
      expect(waits).toEqual([true, false]);
      expect(unavailable).toEqual([]);
    } finally {
      editor.destroy();
      window.removeEventListener("gumply:live-unavailable", onUnavailable);
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });
});

describe("#4qkzg8zp: through the window bridge", () => {
  const withSync = (command: (name: string) => Promise<unknown>) => {
    setupDom();
    (window as unknown as { gumplySync: unknown }).gumplySync = { onState: () => () => undefined, command };
  };
  const ready = { ok: true, result: { phase: "ready", vaultId: "v", role: "owner", deviceName: "Laptop" } };

  it("main's offline refusal makes a normal page that says so", async () => {
    withSync(async (name) => name === "sync.live.open" ? { ok: false, error: "offline" } : ready);
    const unavailable: unknown[] = [];
    const onUnavailable = (event: Event) => unavailable.push((event as CustomEvent).detail);
    window.addEventListener("gumply:live-unavailable", onUnavailable);
    const { windowLiveBridge } = await import("../src/editor/live/live-extension.js");
    const editor = makeEditor("Alpha", [createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge: windowLiveBridge() })]);
    try {
      await settle();
      expect(unavailable).toEqual([{ pageId: "p" }]);
      expect(editor.isEditable).toBe(true);
    } finally {
      editor.destroy();
      window.removeEventListener("gumply:live-unavailable", onUnavailable);
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

  it("a page that gave up while sync's state was being asked for never opens a session", async () => {
    vi.useFakeTimers();
    let answer!: (value: unknown) => void;
    const names: string[] = [];
    withSync((name) => {
      names.push(name);
      return name === "sync.state" ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ ok: true, result: { sessionId: "s", role: "bind" } });
    });
    const { windowLiveBridge } = await import("../src/editor/live/live-extension.js");
    const editor = makeEditor("Alpha", [createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge: windowLiveBridge() })]);
    try {
      await vi.advanceTimersByTimeAsync(LIVE_OPEN_WAIT_MS);
      answer(ready);
      await vi.advanceTimersByTimeAsync(10);
      expect(names).not.toContain("sync.live.open");
      expect(editor.isEditable).toBe(true);
    } finally {
      editor.destroy();
      vi.useRealTimers();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });
});

describe("#4qkzg8zp: a read member", () => {
  it("is locked from the first moment once the role is known", async () => {
    setupDom();
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async () => ({ ok: true, result: { phase: "ready", vaultId: "v", role: "read", deviceName: "Laptop" } }),
    };
    const bridge: LiveBridge = {
      open: () => new Promise(() => undefined),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    };
    const first = makeEditor("read me", [createLiveExtension({ pageId: "a", path: "a.md", kind: "page", bridge })]);
    try {
      await settle();
      expect(first.isEditable).toBe(false);
      // Asking again doesn't answer: the role known from before locks the next page.
      (window as unknown as { gumplySync: { command: unknown } }).gumplySync.command = () => new Promise(() => undefined);
      const second = makeEditor("read me too", [createLiveExtension({ pageId: "b", path: "b.md", kind: "page", bridge })]);
      // TipTap runs `onCreate` a moment after the editor is made.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(second.isEditable).toBe(false);
      second.destroy();
    } finally {
      first.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

  it("marks a later page read-only from the known role before its own role answer arrives", async () => {
    setupDom();
    let answers = 0;
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async () => {
        answers += 1;
        if (answers === 1) return { ok: true, result: { phase: "ready", vaultId: "v", role: "read", deviceName: "Laptop" } };
        return new Promise(() => undefined);
      },
    };
    const bridge: LiveBridge = {
      open: () => new Promise(() => undefined),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    };
    const first = makeEditor("read me", [createLiveExtension({ pageId: "a", path: "a.md", kind: "page", bridge })]);
    const onReadOnly = vi.fn();
    let second: Editor | null = null;
    try {
      await settle();
      expect(first.isEditable).toBe(false);
      second = makeEditor("read me too", [
        createLiveExtension({ pageId: "b", path: "b.md", kind: "page", bridge, onReadOnly }),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(second.isEditable).toBe(false);
      expect(onReadOnly).toHaveBeenCalledTimes(1);
    } finally {
      first.destroy();
      second?.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

  it("clears the known read role only when this page's role answer is another real role", async () => {
    setupDom();
    let role: unknown = "read";
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async () => ({ ok: true, result: { phase: "ready", vaultId: "v", role, deviceName: "Laptop" } }),
    };
    const bridge: LiveBridge = {
      open: () => new Promise(() => undefined),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    };
    const first = makeEditor("read me", [createLiveExtension({ pageId: "a", path: "a.md", kind: "page", bridge })]);
    const onReadOnly = vi.fn();
    let second: Editor | null = null;
    try {
      await settle();
      expect(first.isEditable).toBe(false);
      // A real role answer for this page (a reader promoted to editor) unlocks it and its saving.
      role = "edit";
      second = makeEditor("write me", [
        createLiveExtension({ pageId: "b", path: "b.md", kind: "page", bridge, onReadOnly }),
      ]);
      await settle();
      expect(second.isEditable).toBe(true);
      expect(onReadOnly.mock.calls).toEqual([[true], [false]]);
    } finally {
      first.destroy();
      second?.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

  it("keeps a page read-only when its role answer has no role", async () => {
    setupDom();
    let role: unknown = "read";
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async () => ({ ok: true, result: { phase: "ready", vaultId: "v", role, deviceName: "Laptop" } }),
    };
    const bridge: LiveBridge = {
      open: () => new Promise(() => undefined),
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      subscribe: () => () => undefined,
    };
    const first = makeEditor("read me", [createLiveExtension({ pageId: "a", path: "a.md", kind: "page", bridge })]);
    const onReadOnly = vi.fn();
    let second: Editor | null = null;
    try {
      await settle();
      expect(first.isEditable).toBe(false);
      role = undefined;
      second = makeEditor("read me too", [
        createLiveExtension({ pageId: "b", path: "b.md", kind: "page", bridge, onReadOnly }),
      ]);
      await settle();
      expect(second.isEditable).toBe(false);
      expect(onReadOnly.mock.calls).toEqual([[true]]);
    } finally {
      first.destroy();
      second?.destroy();
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
    }
  });

  it("waits for an empty room to be seeded, then gives up after 15 s, still read-only on the synced file", async () => {
    vi.useFakeTimers();
    setupDom();
    (window as unknown as { gumplySync: unknown }).gumplySync = {
      onState: () => () => undefined,
      command: async () => ({ ok: true, result: { phase: "ready", vaultId: "v", role: "read", deviceName: "Laptop" } }),
    };
    let listener: ((event: LiveEvent) => void) | null = null;
    const closed: string[] = [];
    const unavailable: unknown[] = [];
    const onUnavailable = (event: Event) => unavailable.push((event as CustomEvent).detail);
    window.addEventListener("gumply:live-unavailable", onUnavailable);
    const bridge: LiveBridge = {
      open: async () => ({ sessionId: "s", role: "bind" }),
      update: () => undefined,
      awareness: () => undefined,
      close: (path) => { closed.push(path); },
      subscribe: (_id, _path, next) => { listener = next; return () => { listener = null; }; },
    };
    const editor = makeEditor("Synced text", [
      createLiveExtension({ pageId: "p", path: "p.md", kind: "page", bridge }),
    ]);
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(listener).not.toBeNull();
      expect(editor.isEditable).toBe(false);
      // The room exists but its first text has not come yet (no writer seeded it).
      listener!({ event: "joined" });
      await vi.advanceTimersByTimeAsync(LIVE_WAIT_MS - 20);
      expect(closed).toEqual([]);
      expect(unavailable).toEqual([]);
      expect(editor.getText().trim()).toBe("Synced text");
      await vi.advanceTimersByTimeAsync(20);
      expect(closed).toEqual(["p.md"]);
      expect(unavailable).toEqual([{ pageId: "p" }]);
      expect(editor.isEditable).toBe(false);
      expect(editor.getText().trim()).toBe("Synced text");
    } finally {
      editor.destroy();
      window.removeEventListener("gumply:live-unavailable", onUnavailable);
      delete (window as unknown as { gumplySync?: unknown }).gumplySync;
      vi.useRealTimers();
    }
  });
});

describe("#7igefiqq: a concurrent list move doesn't lose the other device's items", () => {
  const tabAtEnd = (editor: Editor, text: string) => {
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (at < 0 && node.isTextblock && node.textContent === text) at = pos + 1 + node.content.size;
      return at < 0;
    });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
    const event = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    expect(editor.view.someProp("handleKeyDown", (handler) => handler(editor.view, event))).toBe(true);
  };

  it("A Tabs items 3 and 5 while B Tabs items 4 and 5: every item once on both", async () => {
    const page = `Before.\n\n${Array.from({ length: 8 }, (_, i) => `${i + 1}. item ${i + 1}`).join("\n")}\n\nAfter.\n`;
    const hub = new Hub();
    hub.hold = true;
    const a = liveEditor(page, hub, "Laptop A");
    const b = liveEditor(page, hub, "Laptop B");
    await until("B joined", () => hasJoined(b));
    tabAtEnd(a.editor, "item 3");
    tabAtEnd(a.editor, "item 5");
    tabAtEnd(b.editor, "item 4");
    tabAtEnd(b.editor, "item 5");
    hub.release();
    // What a device lost comes back once the other's updates are quiet; the other's own rescue is
    // an update too, so the second device's window can start again from it.
    const done = () => readMarkdown(a.editor) === readMarkdown(b.editor) && readMarkdown(a.editor).includes("item 5\n");
    for (let waited = 0; !done() && waited < RESCUE_MAX_WAIT_MS + 1000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
    await settle();

    const left = readMarkdown(a.editor);
    expect(readMarkdown(b.editor)).toBe(left);
    for (let i = 1; i <= 8; i += 1) expect(left.split(`item ${i}\n`).length - 1, `item ${i} once in:\n${left}`).toBe(1);
  });
});

describe("#9rmus68w: a remote change never puts back a selection the person already moved away from", () => {
  /**
   * A and B live on one page. A selected the word it just typed (a double click), then pressed End:
   * the browser moved the caret to the line's end, and ProseMirror reads that only on its next
   * selectionchange. Something of B's arrives in between. Before the fix, the redraw put the word
   * back as the selection, and A's next key typed over it (hunt 5: "a0", or a whole line).
   */
  async function wordThenEnd() {
    const hub = new Hub();
    const content = "Top line.\n\nMiddle line. a0\n\nBottom line.\n";
    const a = liveEditor(content, hub, "Laptop A");
    const b = liveEditor(content, hub, "Laptop B");
    await until("B joined", () => hasJoined(b));
    // The browser keeps a selection only in an attached, focused editor.
    document.body.appendChild(a.editor.view.dom);
    Object.defineProperty(a.editor.view, "hasFocus", { configurable: true, value: () => true });
    let end = -1;
    a.editor.state.doc.descendants((node, pos) => {
      if (end < 0 && node.isTextblock && node.textContent === "Middle line. a0") end = pos + 1 + node.content.size;
      return end < 0;
    });
    a.editor.view.dispatch(a.editor.state.tr.setSelection(TextSelection.create(a.editor.state.doc, end - 2, end)));
    const at = a.editor.view.domAtPos(end);
    window.getSelection()!.collapse(at.node, at.offset);
    const caretKept = () => {
      const dom = window.getSelection()!;
      return { domCollapsed: dom.isCollapsed, editor: [a.editor.state.selection.from, a.editor.state.selection.to], end };
    };
    const done = () => { a.editor.view.dom.remove(); a.editor.destroy(); b.editor.destroy(); };
    return { hub, a, b, end, caretKept, done };
  }

  it("B's keystroke on another line arrives before ProseMirror read the caret", async () => {
    const { hub, b, end, caretKept, done } = await wordThenEnd();
    hub.hold = true;
    b.editor.view.dispatch(b.editor.state.tr.insertText(" b", b.editor.state.doc.content.size - 1));
    hub.release();
    expect(caretKept()).toEqual({ domCollapsed: true, editor: [end, end], end });
    done();
  });

  // #y5vqbz24 (from the #9rmus68w review): a reset redraws the whole page from the room's state.
  it("a reset arriving before ProseMirror read the caret keeps the caret where the browser put it", async () => {
    const { hub, end, caretKept, done } = await wordThenEnd();
    hub.reset("Top line.\n\nMiddle line. a0\n\nBottom line, reset.\n");
    expect(caretKept()).toEqual({ domCollapsed: true, editor: [end, end], end });
    done();
  });

  it("mid-composition (an input method), the DOM isn't read early: ProseMirror reads it when the composition ends", async () => {
    const { hub, a, b, done } = await wordThenEnd();
    const input = (a.editor.view as unknown as { input: { composing: boolean } }).input;
    const observer = (a.editor.view as unknown as { domObserver: { forceFlush: (always?: boolean) => void } }).domObserver;
    let reads = 0;
    const real = observer.forceFlush.bind(observer);
    observer.forceFlush = (always?: boolean) => { reads += 1; real(always); };
    input.composing = true;
    hub.hold = true;
    b.editor.view.dispatch(b.editor.state.tr.insertText(" b", b.editor.state.doc.content.size - 1));
    hub.release();
    expect(reads).toBe(0);
    input.composing = false;
    b.editor.view.dispatch(b.editor.state.tr.insertText("c", b.editor.state.doc.content.size - 1));
    hub.release();
    expect(reads).toBe(1);
    done();
  });
});

/** Real typing: each character through the editor's text input handlers (input rules), as a keypress. */
function typeKeys(editor: Editor, text: string) {
  const view = editor.view;
  for (const character of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (handler) => handler(view, from, to, character, () => view.state.tr.insertText(character, from, to)));
    if (!handled) view.dispatch(view.state.tr.insertText(character, from, to));
  }
}

const endOfFirstParagraph = (editor: Editor) => editor.state.doc.child(0).nodeSize - 1;

describe("#vmuzmae2 typed marks while another device is in the page", () => {
  const typed = "Paragraph A1 with **bold** and _it_ text.";
  const alone = "Paragraph A1 with **bold** and *it* text.";

  async function typeOnA(peer: "none" | "idle" | "typing") {
    const hub = new Hub();
    const a = liveEditor("top\n\nbottom\n", hub, "Laptop A");
    const b = peer === "none" ? null : liveEditor("top\n\nbottom\n", hub, "Laptop B");
    await until("B joined", () => !b || hasJoined(b));
    a.editor.commands.setTextSelection(endOfFirstParagraph(a.editor));
    for (const character of typed) {
      typeKeys(a.editor, character);
      if (b && peer === "typing") {
        b.editor.commands.setTextSelection(b.editor.state.doc.content.size - 1);
        typeKeys(b.editor, "b");
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await settle();
    const first = readMarkdown(a.editor).split("\n")[0];
    const other = b ? readMarkdown(b.editor) : null;
    a.editor.destroy();
    b?.editor.destroy();
    return { first, mine: other === null || other.split("\n")[0] === first };
  }

  it("alone, the closing ** and _ close the marks", async () => {
    expect((await typeOnA("none")).first).toBe(`top${alone}`);
  });

  it("with a peer in the page, idle, the marks close as alone", async () => {
    const { first, mine } = await typeOnA("idle");
    expect(first).toBe(`top${alone}`);
    expect(mine).toBe(true);
  });

  it("Mod-B with nothing selected still holds after a peer's edit arrives", async () => {
    const hub = new Hub();
    const a = liveEditor("top\n\nbottom\n", hub, "Laptop A");
    const b = liveEditor("top\n\nbottom\n", hub, "Laptop B");
    await until("B joined", () => hasJoined(b));
    a.editor.commands.setTextSelection(endOfFirstParagraph(a.editor));
    a.editor.commands.toggleBold();
    b.editor.commands.setTextSelection(b.editor.state.doc.content.size - 1);
    typeKeys(b.editor, "b");
    await settle();
    typeKeys(a.editor, "x");
    expect(readMarkdown(a.editor).split("\n")[0]).toBe("top**x**");
    a.editor.destroy();
    b.editor.destroy();
  });

  // Each guard of the plugin, with what it stops (red under that guard's mutant).
  async function twoDevices() {
    const hub = new Hub();
    const a = liveEditor("top\n\nbottom\n", hub, "Laptop A");
    const b = liveEditor("top\n\nbottom\n", hub, "Laptop B");
    await until("B joined", () => hasJoined(b));
    const done = () => { a.editor.destroy(); b.editor.destroy(); };
    return { a: a.editor, b: b.editor, done };
  }
  const peerTypesAtBottom = async (b: Editor) => {
    b.commands.setTextSelection(b.state.doc.content.size - 1);
    typeKeys(b, "b");
    await settle();
  };

  it("remote only: Mod-B, a click at the same spot, then a key: not bold, as alone", async () => {
    const { a, b, done } = await twoDevices();
    a.commands.setTextSelection(endOfFirstParagraph(a));
    a.commands.toggleBold();
    await peerTypesAtBottom(b);
    a.commands.setTextSelection(endOfFirstParagraph(a));
    typeKeys(a, "x");
    expect(readMarkdown(a).split("\n")[0]).toBe("topx");
    done();
  });

  it("an undo of an edit elsewhere drops Mod-B, as ProseMirror's own undo does", async () => {
    const { a, b, done } = await twoDevices();
    a.commands.setTextSelection(a.state.doc.content.size - 1);
    typeKeys(a, "zzz");
    await settle();
    a.commands.setTextSelection(endOfFirstParagraph(a));
    a.commands.toggleBold();
    expect(liveUndo(a)).toBe(true);
    await settle();
    expect(readMarkdown(a)).not.toContain("zzz");
    typeKeys(a, "x");
    expect(readMarkdown(a).split("\n")[0]).toBe("topx");
    void b;
    done();
  });

  it("a peer deleting the caret's paragraph: what was stored there isn't put on the new spot", async () => {
    const { a, b, done } = await twoDevices();
    a.commands.setTextSelection(endOfFirstParagraph(a));
    a.commands.toggleBold();
    b.view.dispatch(b.state.tr.delete(0, b.state.doc.child(0).nodeSize));
    await settle();
    typeKeys(a, "x");
    expect(readMarkdown(a)).not.toContain("**");
    expect(readMarkdown(a)).toContain("x");
    done();
  });

  it("a peer changing the marks at the caret: the peer's marks win, Mod-B is dropped (conservative, as before)", async () => {
    const { a, b, done } = await twoDevices();
    a.commands.setTextSelection(endOfFirstParagraph(a));
    a.commands.toggleBold();
    b.commands.setTextSelection({ from: 1, to: 4 });
    b.commands.toggleItalic();
    await settle();
    typeKeys(a, "x");
    expect(readMarkdown(a).split("\n")[0]).toBe("*topx*");
    done();
  });

  it("with a peer typing elsewhere in the page, the marks close as alone", async () => {
    const { first, mine } = await typeOnA("typing");
    expect(first).toBe(`top${alone}`);
    expect(mine).toBe(true);
  });
});
