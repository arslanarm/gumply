/**
 * #5vjgzpbb: a read member's device never writes a live page from its editor. Its file stays at
 * the synced version, so the owner's next commit is simply taken. A save would stamp `updated:`
 * with the reader's time, and from then on every edit by the owner became a conflict copy.
 * The real editor component; only the server API and the desktop bridge are stubbed.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { prosemirrorToYDoc } from "y-prosemirror";
import type { Page } from "@gumply/core";
import type { Editor as TipTapEditor } from "@tiptap/core";
import { setupDom } from "./support/editor.js";

const disk = vi.hoisted(() => ({ version: "", content: "", saves: 0 }));

vi.mock("../src/api/client.js", async (original) => {
  const actual = await original<typeof import("../src/api/client.js")>();
  const known: Record<string, (...args: never[]) => Promise<unknown>> = {
    updatePage: async (id: string, input: { content: string }) => {
      disk.saves += 1;
      disk.content = input.content;
      disk.version = `${disk.version}+`;
      return { id, title: id, content: input.content, updated: disk.version };
    },
  };
  const api = new Proxy({}, { get: (_target, name: string) => known[name] ?? (async () => []) });
  return { ...actual, api };
});

vi.mock("../src/components/PageInk.js", () => ({ PageInk: () => null }));

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
let send: ((event: unknown) => void) | null;
let Editor: typeof import("../src/components/Editor.js").Editor;
let rememberedLivePageState: typeof import("../src/editor/live/live-presence-core.js").rememberedLivePageState;

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const SETUP_TIMEOUT = 60_000;
beforeAll(async () => {
  setupDom();
  ({ Editor } = await import("../src/components/Editor.js"));
  ({ rememberedLivePageState } = await import("../src/editor/live/live-presence-core.js"));
}, SETUP_TIMEOUT);

beforeEach(() => {
  setupDom();
  const view = window as unknown as Record<string, unknown>;
  const shared = globalThis as unknown as Record<string, unknown>;
  shared.IS_REACT_ACT_ENVIRONMENT = true;
  class Observer { observe() {} unobserve() {} disconnect() {} }
  view.ResizeObserver = shared.ResizeObserver = Observer;
  view.IntersectionObserver = shared.IntersectionObserver = Observer;
  view.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  view.requestAnimationFrame = shared.requestAnimationFrame = (run: () => void) => setTimeout(run, 0);
  view.cancelAnimationFrame = shared.cancelAnimationFrame = (id: number) => clearTimeout(id);
  shared.getComputedStyle = window.getComputedStyle.bind(window);
  shared.localStorage = window.localStorage;
  shared.sessionStorage = window.sessionStorage;
  vi.useFakeTimers();
  Object.assign(disk, { version: "2026-01-01T00:01", content: "Base", saves: 0 });
  send = null;
}, SETUP_TIMEOUT);

afterEach(async () => {
  await act(async () => root.unmount());
  delete (window as unknown as { gumplySync?: unknown }).gumplySync;
  vi.useRealTimers();
}, SETUP_TIMEOUT);

/** Open "Note" as a member with `role` in a room that another device already holds. */
async function open(role: "read" | "write", onOutsideAdopted?: (id: string, version: string) => void): Promise<TipTapEditor> {
  (window as unknown as Record<string, unknown>).gumplySync = {
    command: async (name: string) => ({
      ok: true,
      result: name === "sync.live.open" ? { sessionId: "s1", role: "bind" } : { phase: "ready", vaultId: "v1", role },
    }),
    onState: (listener: (event: unknown) => void) => { send = listener; return () => { send = null; }; },
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const page = { id: "Note", title: "Note", icon: null, parentId: null, tags: [], created: disk.version, updated: disk.version, content: "Base" } as unknown as Page;
  await act(async () => root.render(createElement(Editor, {
    page, pages: [], onSaveState: () => undefined, onOpenLink: () => undefined, onCreateLink: () => undefined,
    ...(onOutsideAdopted ? { onOutsideAdopted } : {}),
  })));
  await pass(1000);
  return (container.querySelector(".ProseMirror") as unknown as { editor: TipTapEditor }).editor;
}

/** The owner's room: its state as the page's text `text`. */
function room(editor: TipTapEditor, text: string): Y.Doc {
  const node = editor.schema.nodeFromJSON({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  return prosemirrorToYDoc(node, "prosemirror");
}

const live = (event: string, update?: Uint8Array) => act(async () => {
  send!({ kind: "live", path: "Note.md", sessionId: "s1", event, ...(update ? { update: b64(update) } : {}) });
});

/** The room's state comes, then the owner types twice more. */
async function ownerTypes(editor: TipTapEditor): Promise<void> {
  const doc = room(editor, "Owner");
  await live("reset", Y.encodeStateAsUpdate(doc));
  await live("joined");
  await pass(3000);
  for (const more of [" one", " two"]) {
    const before = Y.encodeStateVector(doc);
    const text = doc.getXmlFragment("prosemirror").get(0) as Y.XmlElement;
    (text.get(0) as Y.XmlText).insert((text.get(0) as Y.XmlText).length, more);
    await live("update", Y.encodeStateAsUpdate(doc, before));
    await pass(3000);
  }
  doc.destroy();
}

it("a read member's live page shows the owner's typing and never saves the file", async () => {
  const editor = await open("read");
  expect(rememberedLivePageState("Note").readOnly).toBe(true);
  await ownerTypes(editor);
  expect(editor.getText().trim()).toBe("Owner one two");
  expect(editor.isEditable).toBe(false);
  expect(disk.saves).toBe(0);
  expect(disk.content).toBe("Base");
});

it("a read member's empty room that gets the owner's first update never saves the file", async () => {
  const editor = await open("read");
  const doc = room(editor, "Owner");
  await live("joined");
  await live("update", Y.encodeStateAsUpdate(doc));
  await pass(3000);
  doc.destroy();
  expect(editor.getText().trim()).toBe("Owner");
  expect(disk.saves).toBe(0);
  expect(disk.content).toBe("Base");
});

it("a writer's live page saves the room's text, as before", async () => {
  const editor = await open("write");
  expect(rememberedLivePageState("Note").readOnly).toBe(false);
  await ownerTypes(editor);
  expect(editor.getText().trim()).toBe("Owner one two");
  expect(disk.saves).toBeGreaterThan(0);
  expect(disk.content.trim()).toBe("Owner one two");
});

/** Main kept another app's edit of the file in a conflict copy; the page goes on with the room's text. */
const outsideCopied = (version: string) => act(async () => {
  const map = (window as unknown as { __gumplyLiveMap?: (request: unknown) => Promise<unknown> }).__gumplyLiveMap!;
  await map({ mode: "copied", pageId: "Note.md", version, text: "Outside" });
  await vi.advanceTimersByTimeAsync(3000);
});

it("a read member's page doesn't save after another app's edit is kept as a copy (#be2fiifc)", async () => {
  const adopted: Array<[string, string]> = [];
  const editor = await open("read", (id, version) => { adopted.push([id, version]); });
  await ownerTypes(editor);
  await outsideCopied("2026-01-01T00:02");
  expect(disk.saves).toBe(0);
  expect(disk.content).toBe("Base");
  // Nothing was written, so the app is told the file's version, as when a save has nothing to write.
  expect(adopted).toEqual([["Note", "2026-01-01T00:02"]]);
});

it("a writer's page saves from the outside version on that path, as before", async () => {
  const editor = await open("write");
  await ownerTypes(editor);
  const before = disk.saves;
  disk.content = "Outside";
  await outsideCopied("2026-01-01T00:02");
  expect(disk.saves).toBeGreaterThan(before);
  expect(disk.content.trim()).toBe("Owner one two");
});
