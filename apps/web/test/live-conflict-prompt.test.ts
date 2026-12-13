/**
 * L-E3b: what the real editor component reports while the file of a live page holds an outside
 * write. Only the server API and the desktop bridge are stubbed; the stubbed server refuses a save
 * that doesn't start from the file's version, like the real one.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Page } from "@gumply/core";
import type { Editor as TipTapEditor } from "@tiptap/core";
import { setupDom } from "./support/editor.js";

const disk = vi.hoisted(() => ({ version: "", content: "", refused: 0 }));

vi.mock("../src/api/client.js", async (original) => {
  const actual = await original<typeof import("../src/api/client.js")>();
  const known: Record<string, (...args: never[]) => Promise<unknown>> = {
    updatePage: async (id: string, input: { content: string; expectedUpdated: string }) => {
      if (input.expectedUpdated !== disk.version) {
        disk.refused += 1;
        throw new actual.ApiRequestError(409, "The page changed on disk");
      }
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
let states: string[];
let adopted: string[][];
let typing: TipTapEditor;
let Editor: typeof import("../src/components/Editor.js").Editor;
let rememberedLivePageState: typeof import("../src/editor/live/live-presence-core.js").rememberedLivePageState;

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const type = (text: string) => act(async () => { typing.commands.insertContentAt(typing.state.doc.content.size - 1, text); });
/** What main sends once the outside bytes are in a conflict copy. */
const copied = (version: string, content = "Outside") => act(async () => {
  await (window as unknown as { __gumplyLiveMap: (request: unknown) => Promise<unknown> }).__gumplyLiveMap({ mode: "copied", pageId: "Note.md", version, text: content });
});

// #dfnytm9t: loading the editor takes seconds while another full run shares the machine (past the
// 10 s hook default). Load it once, before the first test, with room to spare.
const SETUP_TIMEOUT = 60_000;
beforeAll(async () => {
  setupDom();
  ({ Editor } = await import("../src/components/Editor.js"));
  ({ rememberedLivePageState } = await import("../src/editor/live/live-presence-core.js"));
}, SETUP_TIMEOUT);

beforeEach(async () => {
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
  view.gumplySync = {
    command: async (name: string) => ({ ok: true, result: name === "sync.live.open" ? { sessionId: "s1", role: "seed" } : { vaultId: "v1" } }),
    onState: () => () => undefined,
  };
  vi.useFakeTimers();

  Object.assign(disk, { version: "2026-01-01T00:01", content: "Base", refused: 0 });
  states = [];
  adopted = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const page = { id: "Note", title: "Note", icon: null, parentId: null, tags: [], created: disk.version, updated: disk.version, content: "Base" } as unknown as Page;
  await act(async () => root.render(createElement(Editor, {
    page, pages: [], onSaveState: (state) => states.push(state), onOutsideAdopted: (...args) => adopted.push(args), onOpenLink: () => undefined, onCreateLink: () => undefined,
  })));
  await pass(1000);
  typing = (container.querySelector(".ProseMirror") as unknown as { editor: TipTapEditor }).editor;
  expect(rememberedLivePageState("Note").active).toBe(true);
  states.length = 0;
}, SETUP_TIMEOUT);

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
}, SETUP_TIMEOUT);

it("a save refused while the outside write is being copied asks nothing, and goes through after the copy", async () => {
  disk.version = "2026-01-01T00:02";
  await type(" typed");
  await pass(2500);
  expect(disk.refused).toBe(1);
  expect(disk.content).toBe("Base");
  await copied("2026-01-01T00:02");
  await pass(10_000);
  expect(disk.content).toBe("Base typed");
  expect(states).not.toContain("conflict");
  expect(states.at(-1)).toBe("saved");
});

it("with nobody typing, the file gets the page's text once the outside text is in the copy", async () => {
  Object.assign(disk, { version: "2026-01-01T00:02", content: "Outside" });
  await copied("2026-01-01T00:02", "Outside");
  await pass(1000);
  expect(disk.content).toBe("Base");
  expect(states).not.toContain("conflict");

  // Only the properties differed: the file already has the page's text, so nothing is written.
  disk.version = "2026-01-01T00:03";
  await copied("2026-01-01T00:03", "Base");
  await pass(1000);
  expect(disk.version).toBe("2026-01-01T00:03");
});

it("only the properties changed outside: nothing is written, the app hears which version, and typing is saved from it", async () => {
  const outside = (text: string, version: string) => act(async () => {
    await (window as unknown as { __gumplyLiveMap: (request: unknown) => Promise<unknown> }).__gumplyLiveMap({
      mode: "outside", pageId: "Note.md", base: "---\ntags: []\n---\nBase\n", frontmatter: "---\ntags: []\n---\n", text, version,
    });
  });
  disk.version = "2026-01-01T00:02";
  await outside("---\ntags: [new]\n---\nBase\n", "2026-01-01T00:02");
  await pass(1000);
  expect(disk.version).toBe("2026-01-01T00:02");
  expect(adopted).toEqual([["Note", "2026-01-01T00:02"]]);

  await type(" typed");
  await pass(1000);
  expect(disk.content).toBe("Base typed");
  expect(disk.refused).toBe(0);

  // With typing not saved yet, the save itself tells the app.
  await type(" more");
  disk.version = "2026-01-01T00:03";
  await outside("---\ntags: [newer]\n---\nBase\n", "2026-01-01T00:03");
  await pass(1000);
  expect(disk.content).toBe("Base typed more");
  expect(adopted).toHaveLength(1);
  expect(states).not.toContain("conflict");
});

it("a conflict that stays is asked about, and the file is left alone", async () => {
  disk.version = "2026-01-01T00:02";
  await type(" typed");
  await pass(1000);
  // The file changed again: the version of the copied bytes is no longer the file's.
  disk.version = "2026-01-01T00:03";
  await copied("2026-01-01T00:02");
  await pass(1000);
  expect(states).not.toContain("conflict");
  await pass(10_000);
  expect(disk.refused).toBeGreaterThan(1);
  expect(states.at(-1)).toBe("conflict");
  expect(disk.content).toBe("Base");
});
