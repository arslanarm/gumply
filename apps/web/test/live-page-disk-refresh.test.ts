/**
 * L-E3b ruling (a): the app's own disk poll and a live page, through the real `App`.
 * While a page is live the live map owns its outside edits, so the poll must not reload it; an
 * outside rename or delete is still followed, and a page that isn't live reloads as before.
 * Only the server API and the editor are stubbed.
 */
import { act, createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page, PageMeta } from "@gumply/core";
import { setupDom } from "./support/editor.js";

/** The vault on "disk": what the stubbed server answers from. */
const disk = vi.hoisted(() => ({ pages: new Map<string, unknown>(), redirects: new Map<string, string>() }));

/** What the app last gave the editor. */
const editorProps = vi.hoisted(() => ({}) as { page?: Page; adopt?: ((id: string, version: string) => void) | undefined });

vi.mock("../src/api/client.js", async (original) => {
  const actual = await original<typeof import("../src/api/client.js")>();
  const known: Record<string, (...args: never[]) => Promise<unknown>> = {
    listPages: async () => [...disk.pages.values()].map((page) => {
      const { content: _content, ...meta } = page as Page;
      return meta;
    }),
    getPage: async (id: string) => {
      const page = disk.pages.get(disk.redirects.get(id) ?? id);
      if (!page) throw new actual.ApiRequestError(404, "Page not found");
      return page;
    },
    backlinks: async () => [],
    listTrash: async () => [],
    health: async () => ({ ok: true, vaultPath: "/vault", desktop: false }),
  };
  const api = new Proxy({}, { get: (_target, name: string) => known[name] ?? (async () => { throw new Error(`api.${name} is not stubbed`); }) });
  return { ...actual, api };
});

vi.mock("../src/components/Editor.js", () => ({
  // Like the real editor, it takes the page's content when it mounts and keeps it until a remount.
  Editor: ({ page, onReady, onOutsideAdopted }: { page: Page; onReady?: (controls: unknown) => void; onOutsideAdopted?: (id: string, version: string) => void }) => {
    editorProps.page = page;
    editorProps.adopt = onOutsideAdopted;
    const [content] = useState(page.content);
    useEffect(() => {
      onReady?.({ pageId: page.id, flush: async () => undefined, isDirty: () => false, getSelection: () => null, focusAt: () => undefined, focusBody: () => undefined, getMarkdown: () => content, outline: () => [], subscribeOutline: () => () => undefined, retire: () => undefined, revealImage: () => false });
    }, []);
    return createElement("div", { "data-testid": "editor-stub" }, content);
  },
}));

const page = (id: string, content: string, minute: number): Page => ({
  id,
  title: id,
  icon: null,
  parentId: null,
  tags: [],
  created: "2026-01-01T00:00:00.000Z",
  updated: `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
  content,
} as unknown as Page & PageMeta);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let live: typeof import("../src/editor/live/live-presence-core.js");
let App: typeof import("../src/App.js").App;

const settle = () => act(async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
/** One round of the app's 2 s poll. */
const poll = async () => {
  await act(async () => { vi.advanceTimersByTime(2000); });
  await settle();
};
const body = () => container.querySelector('[data-testid="editor-stub"]')?.textContent ?? null;

// #dfnytm9t: loading the whole app takes seconds while another full run shares the machine (past the
// 10 s hook default). Load it once, before the first test, with room to spare.
const SETUP_TIMEOUT = 60_000;
beforeAll(async () => {
  setupDom();
  live = await import("../src/editor/live/live-presence-core.js");
  ({ App } = await import("../src/App.js"));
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
  window.HTMLElement.prototype.scrollIntoView = () => undefined;
  shared.localStorage = window.localStorage;
  shared.sessionStorage = window.sessionStorage;
  disk.redirects.clear();
  disk.pages.clear();
  disk.pages.set("Note", page("Note", "before", 1));
  disk.pages.set("Other", page("Other", "other", 1));
  window.location.hash = "#/Note";
  // The poll is the only clock under the test's control.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  window.setInterval = globalThis.setInterval as unknown as typeof window.setInterval;
  window.clearInterval = globalThis.clearInterval as unknown as typeof window.clearInterval;

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(App)));
  await settle();
  expect(body()).toBe("before");
}, SETUP_TIMEOUT);

afterEach(async () => {
  await act(async () => root.unmount());
  live.rememberLivePageState("Note", { active: false, offline: false, readOnly: false });
  vi.useRealTimers();
}, SETUP_TIMEOUT);

const goLive = () => live.rememberLivePageState("Note", { active: true, offline: false, readOnly: false });

describe("L-E3b: the disk poll and a live page (App)", () => {
  it("an outside edit doesn't reload a live page, and does once the session has ended", async () => {
    goLive();
    disk.pages.set("Note", page("Note", "after", 2));
    await poll();
    expect(body()).toBe("before");

    live.rememberLivePageState("Note", { active: false, offline: false, readOnly: false });
    await poll();
    expect(body()).toBe("after");
  });

  it("takes over the properties of a live page for exactly the version the session has accounted for", async () => {
    goLive();
    const tagged = (tag: string, minute: number) => ({ ...page("Note", "before", minute), tags: [tag] }) as Page;
    const seen = tagged("new", 2);
    disk.pages.set("Note", seen);
    await poll();
    // The poll alone must not: the editor would save from a version nobody has looked at.
    expect(editorProps.page?.tags).toEqual([]);
    expect(editorProps.page?.updated).not.toBe(seen.updated);
    editorProps.adopt!("Note", seen.updated);
    await settle();
    expect(editorProps.page?.tags).toEqual(["new"]);
    expect(editorProps.page?.updated).toBe(seen.updated);

    // Changed again before the app looked: that write hasn't been accounted for.
    const accounted = tagged("second", 3);
    disk.pages.set("Note", tagged("third", 4));
    editorProps.adopt!("Note", accounted.updated);
    await settle();
    expect(editorProps.page?.updated).toBe(seen.updated);
    expect(body()).toBe("before");
  });

  it("doesn't go back to the version before one the app has since taken", async () => {
    goLive();
    const tagged = (tag: string, minute: number) => ({ ...page("Note", "before", minute), tags: [tag] }) as Page;
    disk.pages.set("Note", tagged("second", 3));
    editorProps.adopt!("Note", tagged("second", 3).updated);
    await settle();
    expect(editorProps.page?.tags).toEqual(["second"]);
    // The answer for the earlier write comes last.
    disk.pages.set("Note", tagged("first", 2));
    editorProps.adopt!("Note", tagged("first", 2).updated);
    await settle();
    expect(editorProps.page?.tags).toEqual(["second"]);
  });

  it("a live page's late answer leaves the page opened after it, and one that moved, alone", async () => {
    goLive();
    const adopt = editorProps.adopt!;
    disk.pages.set("Moved", { ...page("Moved", "before", 2), tags: ["new"] });
    disk.redirects.set("Note", "Moved");
    adopt("Note", page("Moved", "", 2).updated);
    await settle();
    expect(editorProps.page).toMatchObject({ id: "Note", tags: [] });
    disk.redirects.clear();

    disk.pages.set("Note", { ...page("Note", "before", 2), tags: ["new"] });
    await act(async () => { window.location.hash = "#/Other"; window.dispatchEvent(new window.Event("hashchange")); });
    await settle();
    expect(editorProps.page?.id).toBe("Other");
    adopt("Note", page("Note", "", 2).updated);
    await settle();
    expect(editorProps.page).toMatchObject({ id: "Other", tags: [], content: "other" });
  });

  it("#kzkvfbg7: a live page renamed on another device is followed as soon as its editor took the new properties", async () => {
    goLive();
    const adopt = editorProps.adopt!;
    disk.pages.delete("Note");
    disk.pages.set("Renamed", { ...page("Renamed", "before", 2), title: "Renamed" });
    disk.redirects.set("Note", "Renamed");
    // No poll: the editor's answer alone.
    adopt("Note", page("Renamed", "", 2).updated);
    await settle();
    expect(decodeURIComponent(window.location.hash)).toContain("Renamed");
    expect(editorProps.page).toMatchObject({ id: "Renamed", title: "Renamed" });
    expect(body()).toBe("before");
  });

  it("an outside edit reloads a page that isn't live", async () => {
    disk.pages.set("Note", page("Note", "after", 2));
    await poll();
    expect(body()).toBe("after");
  });

  it("an outside rename of a live page is followed", async () => {
    goLive();
    disk.pages.delete("Note");
    disk.pages.set("Renamed", page("Renamed", "before", 2));
    disk.redirects.set("Note", "Renamed");
    await poll();
    expect(decodeURIComponent(window.location.hash)).toContain("Renamed");
    expect(body()).toBe("before");
  });

  it("an outside delete of a live page is followed", async () => {
    goLive();
    disk.pages.delete("Note");
    await poll();
    expect(body()).toBeNull();
    expect(container.querySelector('[data-testid="page-not-found"]')).not.toBeNull();
  });
});
