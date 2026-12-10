/**
 * L-E2: the renderer live binding over a bridge double. No socket and no key
 * in this process: only base64 Yjs/awareness bytes cross the double.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { encodeAwarenessUpdate } from "y-protocols/awareness";
import { makeEditor, readMarkdown, setupDom } from "./support/editor.js";
import { createLiveExtension, type LiveBridge, type LiveEvent } from "../src/editor/live/live-extension.js";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const unb64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

/** One relay for every client; holds delivery to model an offline spell. */
class Hub {
  doc = new Y.Doc();
  clients = new Map<string, (event: LiveEvent) => void>();
  roles = new Map<string, "seed" | "bind">();
  awareness = new Map<string, string>();
  hold = false;
  queued: Array<{ except: string; update: string }> = [];
  private nextId = 0;

  client(): LiveBridge {
    const id = `c${(this.nextId += 1)}`;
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
        this.awareness.set(id, awareness);
        for (const [other, listener] of this.clients) if (other !== id) listener({ event: "awareness", awareness });
      },
      close: () => { this.clients.delete(id); },
      subscribe: (sessionId, listener) => {
        this.clients.set(sessionId, listener);
        setTimeout(() => {
          if (this.roles.get(sessionId) === "bind") listener({ event: "reset", update: b64(Y.encodeStateAsUpdate(this.doc)) });
          listener({ event: "joined", seed: this.roles.get(sessionId) === "seed" });
        }, 0);
        return () => this.clients.delete(sessionId);
      },
    };
  }

  broadcast(except: string, event: LiveEvent) {
    for (const [id, listener] of this.clients) if (id !== except) listener(event);
  }

  release() {
    this.hold = false;
    for (const { except, update } of this.queued) this.broadcast(except, { event: "update", update });
    this.queued = [];
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function liveEditor(content: string, hub: Hub, name: string, kind = "page", enabled = true) {
  const states: Array<{ sessionId: string | null; joined: boolean }> = [];
  const editor = makeEditor(content, [
    createLiveExtension({ pageId: "page", path: "page.md", root: "/vault", kind, enabled, bridge: hub.client(), user: { name }, onState: (state) => states.push(state) }),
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
    await settle();
    const b = liveEditor("base\n", hub, "Laptop B");
    await settle();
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

  it("cursors appear with the device name", async () => {
    const hub = new Hub();
    const a = liveEditor("one\n", hub, "Laptop A");
    await settle();
    const b = liveEditor("one\n", hub, "Laptop B");
    await settle();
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
      createLiveExtension({ pageId: "Map.canvas", path: "Map.canvas", root: "/vault", kind: "whiteboard", bridge: spy }),
    ]);
    await settle();
    expect(opened).not.toHaveBeenCalled();
    expect(editor.state.doc.textContent.length).toBeGreaterThan(0);
    editor.destroy();
  });

  it("a remote update during IME composition doesn't clear the composing block's source", async () => {
    const hub = new Hub();
    const a = liveEditor("First __bold__ block.\n\nSecond block.", hub, "Laptop A");
    await settle();
    const b = liveEditor("First __bold__ block.\n\nSecond block.", hub, "Laptop B");
    await settle();

    Object.defineProperty(a.editor.view, "composing", { configurable: true, get: () => true });
    const endOfSecond = a.editor.state.doc.content.size - 1;
    b.editor.view.dispatch(b.editor.state.tr.insertText("x", b.editor.state.doc.content.size - 1));
    await settle();

    const first = a.editor.state.doc.child(0);
    expect(typeof first.attrs.blockSource).toBe("string");
    expect(a.editor.state.doc.textContent).toContain("x");
    a.editor.destroy();
    b.editor.destroy();
  });
});
