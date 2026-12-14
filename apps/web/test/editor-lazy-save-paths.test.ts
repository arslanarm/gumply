/**
 * #acx8dmzx: the editor reads its text when it saves, not on every key. A key typed just before
 * Cmd+S, a vault switch, closing or quitting the desktop app (`__gumplyFlush`), a crash reload,
 * closing or reloading the tab (`beforeunload`/`pagehide`) or leaving the page (unmount) must still
 * reach the file at once, exactly as when every key was serialised. The real editor component,
 * with only the server API stubbed; no quiet (debounce) time passes in any of these tests.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Page } from "@gumply/core";
import type { Editor as TipTapEditor } from "@tiptap/core";
import { ySyncPluginKey } from "y-prosemirror";
import { setupDom } from "./support/editor.js";

const disk = vi.hoisted(() => ({ version: "", content: "", writes: [] as string[], exitWrites: [] as string[], conflict: false }));

vi.mock("../src/api/client.js", async (original) => {
  const actual = await original<typeof import("../src/api/client.js")>();
  const write = (id: string, input: { content: string }, log: string[]) => {
    log.push(input.content);
    disk.content = input.content;
    disk.version = `${disk.version}+`;
    return { id, title: id, content: input.content, updated: disk.version };
  };
  const known: Record<string, (...args: never[]) => unknown> = {
    updatePage: async (id: string, input: { content: string }) => {
      // #2dkakces: the page changed on disk since this editor loaded it.
      if (disk.conflict) throw new actual.ApiRequestError(409, "Page changed on disk");
      return write(id, input, disk.writes);
    },
    updatePageOnExit: (id: string, input: { content: string }) => Promise.resolve(write(id, input, disk.exitWrites)),
  };
  const api = new Proxy({}, { get: (_target, name: string) => known[name] ?? (async () => []) });
  return { ...actual, api };
});

vi.mock("../src/components/PageInk.js", () => ({ PageInk: () => null }));

let root: ReturnType<typeof createRoot> | null;
let typing: TipTapEditor;
let removeGuards: (() => void) | null = null;
let Editor: typeof import("../src/components/Editor.js").Editor;
let installUnloadGuards: typeof import("../src/lib/pending-saves.js").installUnloadGuards;

// #dzvty329: loading the editor's modules takes seconds while another full run shares the machine
// (past the 10 s hook default); load them once, with room to spare.
const SETUP_TIMEOUT = 60_000;
beforeAll(async () => {
  setupDom();
  ({ Editor } = await import("../src/components/Editor.js"));
  ({ installUnloadGuards } = await import("../src/lib/pending-saves.js"));
}, SETUP_TIMEOUT);
let controls: { isDirty(): boolean; freeze(): void; thaw(): void; turnInto(kind: "h1"): boolean } | undefined;

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
/** One key at the end of the page, then nothing: the autosave quiet never ends in these tests. */
const typeKey = (text: string) => act(async () => {
  typing.commands.insertContentAt(typing.state.doc.content.size - 1, text);
});

let container: HTMLDivElement;
/** (Re)mount the editor on the page as it is on disk; a new key is a new editor, as App's remount. */
const mountEditor = async (key: string) => {
  const page = { id: "Note", title: "Note", icon: null, parentId: null, tags: [], created: disk.version, updated: disk.version, content: disk.content } as unknown as Page;
  await act(async () => root!.render(createElement(Editor, {
    key, page, pages: [], onSaveState: () => undefined, onOpenLink: () => undefined, onCreateLink: () => undefined,
    onReady: (ready: { isDirty(): boolean; freeze(): void; thaw(): void; turnInto(kind: "h1"): boolean }) => { controls = ready; },
  })));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  typing = (container.querySelector(".ProseMirror") as unknown as { editor: TipTapEditor }).editor;
};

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
  vi.useFakeTimers();

  controls = undefined;
  Object.assign(disk, { version: "2026-01-01T00:01", content: "Base", writes: [], exitWrites: [], conflict: false });
  removeGuards = installUnloadGuards();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await mountEditor("first");
  // The open itself writes nothing.
  expect(disk.writes).toEqual([]);
}, SETUP_TIMEOUT);

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  removeGuards?.();
  removeGuards = null;
  vi.useRealTimers();
}, SETUP_TIMEOUT);

/**
 * A key the way a person types it, through ProseMirror's input handlers (which a non-editable view
 * refuses). Over the whole page: with a caret, ProseMirror leaves the key to the browser, which
 * jsdom doesn't do; a browser itself refuses keys in a contenteditable="false" view.
 */
const pressKey = (char: string) => act(async () => {
  typing.commands.selectAll();
  typing.view.dom.dispatchEvent(new window.KeyboardEvent("keypress", { key: char, charCode: char.charCodeAt(0), bubbles: true, cancelable: true }));
});

it("#2dkakces: a frozen editor (a Reload is keeping its text) refuses keys until it is thawed", async () => {
  await pressKey("X");
  expect(typing.getText()).toBe("X");
  controls!.freeze();
  expect(typing.view.dom.getAttribute("contenteditable")).toBe("false");
  await pressKey("Y");
  expect(typing.getText()).toBe("X");
  controls!.thaw();
  expect(typing.view.dom.getAttribute("contenteditable")).toBe("true");
  await pressKey("Z");
  expect(typing.getText()).toBe("Z");
});

it("#gb77kfhz: a frozen editor refuses commands too (toolbar mark, palette turn-into), and says so", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const before = typing.getJSON();
  controls!.freeze();
  // Selecting still works in a frozen view (only changes to the text are refused)...
  await act(async () => { typing.commands.setTextSelection({ from: 1, to: 3 }); });
  expect([typing.state.selection.from, typing.state.selection.to]).toEqual([1, 3]);
  // ...so the selection toolbar's Bold can be clicked.
  await act(async () => { typing.chain().selectAll().toggleBold().run(); });
  // The palette's "Turn into Heading 1".
  await act(async () => { controls!.turnInto("h1"); });
  await settle();
  expect(typing.getJSON()).toEqual(before);
  // Nothing changed, so nothing is waiting to be saved that a Reload's retire could drop.
  expect(controls!.isDirty()).toBe(false);
  expect(warn).toHaveBeenCalledWith("[reload] edit_refused_frozen");
  controls!.thaw();
  await act(async () => { typing.chain().selectAll().toggleBold().run(); });
  expect(typing.getJSON()).not.toEqual(before);
  warn.mockRestore();
});

it("#gb77kfhz: the editor a Reload brings back isn't frozen, though the old one went without a thaw", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  controls!.freeze();
  // A Reload's success path: the frozen editor is retired and replaced, never thawed.
  const frozen = typing;
  await mountEditor("reloaded");
  expect(typing).not.toBe(frozen);
  expect(typing.view.dom.getAttribute("contenteditable")).toBe("true");
  // A key and a command both apply...
  await pressKey("K");
  expect(typing.getText()).toBe("K");
  await act(async () => { typing.chain().selectAll().toggleBold().run(); });
  expect(typing.getHTML()).toContain("<strong>K</strong>");
  expect(warn).not.toHaveBeenCalledWith("[reload] edit_refused_frozen");
  // ...and are saved.
  let report: unknown;
  await act(async () => { report = await window.__gumplyFlush!(); });
  expect(report).toMatchObject({ saved: true });
  expect(disk.writes.at(-1)).toBe("**K**");
  warn.mockRestore();
});

it("#gb77kfhz: a peer's change on a live page still applies to a frozen editor", async () => {
  controls!.freeze();
  await act(async () => {
    typing.view.dispatch(typing.state.tr.insertText("P", 1).setMeta(ySyncPluginKey, { isChangeOrigin: true }));
  });
  expect(typing.getText()).toBe("PBase");
  // A local one with other y-sync meta (not a peer's) is still refused.
  await act(async () => {
    typing.view.dispatch(typing.state.tr.insertText("L", 1).setMeta(ySyncPluginKey, { isChangeOrigin: false }));
  });
  expect(typing.getText()).toBe("PBase");
  controls!.thaw();
});

it("#2dkakces: freezing a saved editor leaves it saved (no update event, no write)", async () => {
  controls!.freeze();
  await settle();
  expect(controls!.isDirty()).toBe(false);
  controls!.thaw();
  await settle();
  expect(controls!.isDirty()).toBe(false);
  expect(disk.writes).toEqual([]);
});

it("#2dkakces: a save that conflicts is reported as a conflict, not only as failed", async () => {
  disk.conflict = true;
  await typeKey("!");
  let report: unknown;
  await act(async () => { report = await window.__gumplyFlush!(); });
  expect(report).toMatchObject({ saved: false, unsaved: [{ kind: "page", failed: true, conflict: true }] });
  // Resolved (the next write lands), so no conflicted saver outlives this test.
  disk.conflict = false;
  await act(async () => { report = await window.__gumplyFlush!(); });
  expect(report).toMatchObject({ saved: true });
});

it("Cmd+S writes the key typed just before it", async () => {
  await typeKey("!");
  await act(async () => {
    window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "s", code: "KeyS", ctrlKey: true, bubbles: true }));
  });
  await settle();
  expect(disk.writes).toEqual(["Base!"]);
});

it("a vault switch, closing or quitting the desktop app (__gumplyFlush) writes it", async () => {
  await typeKey("!");
  let report: unknown;
  await act(async () => { report = await window.__gumplyFlush!(); });
  expect(disk.writes).toEqual(["Base!"]);
  expect(report).toMatchObject({ saved: true });
});

it("the crash screen's reload flushes it before reloading", async () => {
  const { reloadAfterCrash } = await import("../src/lib/root-error.js");
  await typeKey("!");
  const reload = vi.fn(() => {
    // What the reload would find on disk.
    expect(disk.content).toBe("Base!");
  });
  await act(async () => {
    await reloadAfterCrash({ clearLastPage: () => undefined, requestLandingPage: () => undefined, goHome: () => undefined, reload });
  });
  expect(reload).toHaveBeenCalledTimes(1);
  expect(disk.writes).toEqual(["Base!"]);
});

it("closing or reloading the tab sends it with the exit save, synchronously", async () => {
  await typeKey("!");
  const event = new window.Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  // Sent during the event itself: nothing after it is guaranteed to run.
  expect(disk.exitWrites).toEqual(["Base!"]);
  expect(event.defaultPrevented).toBe(false);
});

it("pagehide alone (mobile, bfcache) sends it too", async () => {
  await typeKey("!");
  window.dispatchEvent(new window.Event("pagehide"));
  expect(disk.exitWrites).toEqual(["Base!"]);
});

it("leaving the page (the editor unmounts) writes it", async () => {
  await typeKey("!");
  await act(async () => root!.unmount());
  root = null;
  await settle();
  expect(disk.writes).toEqual(["Base!"]);
});

it("several keys before a flush are one write of the newest text", async () => {
  await typeKey("a");
  await typeKey("b");
  await typeKey("c");
  await act(async () => { await window.__gumplyFlush!(); });
  expect(disk.writes).toEqual(["Baseabc"]);
});

it("a key not written yet counts as unsaved, so an outside change never reloads over it", async () => {
  const { hasUnsavedChanges } = await import("../src/lib/pending-saves.js");
  expect(controls?.isDirty()).toBe(false);
  await typeKey("!");
  // What App asks before a reload from disk (reloadDecision) and before closing (hasUnsavedChanges).
  expect(controls?.isDirty()).toBe(true);
  expect(hasUnsavedChanges()).toBe(true);
  await act(async () => { await window.__gumplyFlush!(); });
  expect(controls?.isDirty()).toBe(false);
  expect(hasUnsavedChanges()).toBe(false);
});
