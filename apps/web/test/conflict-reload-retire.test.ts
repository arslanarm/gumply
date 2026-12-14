/**
 * #7d6eqecd (CI Linux desktop.spec.ts:916, N8): after a save conflict, Reload keeps the editor's
 * text in History ("Before reload") and loads the page from disk. The old editor's saver is then
 * moot: it must be retired before the editor goes, or since #pwr9v7dx its conflicted last write
 * counts as unsaved and quit asks "couldn't be saved". Through the real `App`; only the server API
 * and the editor are stubbed.
 */
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page, PageMeta } from "@gumply/core";
import { setupDom } from "./support/editor.js";

const calls = vi.hoisted(() => ({
  order: [] as string[],
  kept: [] as unknown[],
  /** #2dkakces: whether the editor refuses input, as seen when each keep request went out. */
  frozen: false,
  frozenAtKeep: [] as boolean[],
  /** #2dkakces: the next page fetches (the Reload's refetch) wait on this, or fail, when set. */
  refetch: null as Promise<void> | null,
  keepFails: false,
}));

vi.mock("../src/api/client.js", async (original) => {
  const actual = await original<typeof import("../src/api/client.js")>();
  const note = {
    id: "Note",
    title: "Note",
    icon: null,
    parentId: null,
    tags: [],
    created: "2026-01-01T00:00:00.000Z",
    updated: "2026-01-01T00:01:00.000Z",
    content: "on disk",
  } as unknown as Page & PageMeta;
  const other = { ...note, id: "Other", title: "Other", content: "other page" };
  const known: Record<string, (...args: never[]) => Promise<unknown>> = {
    listPages: async () => [note, other].map(({ content: _content, ...meta }) => meta),
    getPage: async (id: never) => {
      calls.order.push("fetch");
      if (calls.refetch) await calls.refetch;
      return id === "Other" ? other : note;
    },
    backlinks: async () => [],
    listTrash: async () => [],
    health: async () => ({ ok: true, vaultPath: "/vault", desktop: false }),
    keepUnsaved: async (_id: never, input: never) => {
      calls.order.push("keep");
      calls.kept.push(input);
      calls.frozenAtKeep.push(calls.frozen);
      if (calls.keepFails) throw new Error("offline");
      return {};
    },
  };
  const api = new Proxy({}, { get: (_target, name: string) => known[name] ?? (async () => { throw new Error(`api.${name} is not stubbed`); }) });
  return { ...actual, api };
});

vi.mock("../src/components/Editor.js", () => ({
  // An editor whose last save conflicted: dirty, and it says so through onSaveState.
  Editor: ({ page, onReady, onSaveState }: { page: Page; onReady?: (controls: unknown) => void; onSaveState?: (state: string) => void }) => {
    useEffect(() => {
      calls.order.push(`mount:${page.content}`);
      onReady?.({
        pageId: page.id,
        flush: async () => undefined,
        isDirty: () => true,
        getSelection: () => null,
        focusAt: () => undefined,
        focusBody: () => undefined,
        getMarkdown: () => "mine",
        freeze: () => { calls.frozen = true; calls.order.push("freeze"); },
        thaw: () => { calls.frozen = false; calls.order.push("thaw"); },
        outline: () => [],
        subscribeOutline: () => () => undefined,
        retire: () => calls.order.push("retire"),
        revealImage: () => false,
      });
      onSaveState?.("conflict");
      return () => { calls.order.push("unmount"); };
    }, []);
    return createElement("div", { "data-testid": "editor-stub" }, page.content);
  },
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let App: typeof import("../src/App.js").App;
/**
 * #pqqbj84u: wait until what the next assertions look at has happened, not for a fixed number of
 * turns (a loaded full run needed more). Each poll is its own `act` turn, so React renders what a
 * timer or a request scheduled meanwhile; one `act` held open over the whole wait would not.
 * Bounded below the test's own 5 s, so a step that never comes fails by name.
 */
const until = async (what: string, ready: () => boolean) => {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    if (!ready()) throw new Error(`still waiting for: ${what}`);
  }, { timeout: 4_000, interval: 5 });
};
/**
 * Before checking that something did NOT happen: absence has no state to wait on, so give a late,
 * wrong step a quiet stretch of turns to show up in.
 */
const quiet = () => act(async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });
/** The order since the last `step` (nothing if it hasn't happened), so a wait can't pass on an earlier step. */
const after = (step: string) => {
  const at = calls.order.lastIndexOf(step);
  return at < 0 ? [] : calls.order.slice(at);
};
const reloadButton = () => container.querySelector<HTMLButtonElement>('[data-testid="conflict-reload"]');

// The App's modules take seconds to load while another full run shares the machine (past the
// 10 s hook default, as in #dzvty329): load them once, with room to spare.
const SETUP_TIMEOUT = 60_000;
beforeAll(async () => {
  setupDom();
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
  calls.order.length = 0;
  calls.kept.length = 0;
  calls.frozen = false;
  calls.frozenAtKeep.length = 0;
  calls.refetch = null;
  calls.keepFails = false;
  window.location.hash = "#/Note";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(App)));
  // The page is open in the (stub) editor, its save conflicted: Reload is offered.
  await until("the conflict's Reload", () => reloadButton() !== null);
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe("#7d6eqecd: Reload after a save conflict", () => {
  it("keeps the text in History, then retires the old editor's saver before it goes", async () => {
    await act(async () => { reloadButton()!.click(); });
    await until("the reloaded editor", () => after("keep").includes("mount:on disk"));
    expect(calls.kept).toEqual([{ content: "mine" }]);
    const order = calls.order.slice(calls.order.indexOf("keep"));
    // Kept first; retired once the page is back, before the old editor unmounts for the reloaded one.
    expect(order.slice(0, 3)).toEqual(["keep", "fetch", "retire"]);
    expect(order).toContain("unmount");
    expect(order.indexOf("retire")).toBeLessThan(order.indexOf("unmount"));
  });

  const clickReload = async () => {
    await act(async () => { reloadButton()!.click(); });
  };

  /** The Reload's refetch, held until `release` (or failed by `fail`). */
  const holdRefetch = () => {
    let release!: () => void;
    let fail!: () => void;
    calls.refetch = new Promise<void>((resolve, reject) => { release = resolve; fail = () => reject(new Error("offline")); });
    return { release: async () => { await act(async () => release()); }, fail: async () => { await act(async () => fail()); } };
  };

  it("#2dkakces: the editor refuses keys from the text being kept until the page is back, and only then goes", async () => {
    const refetch = holdRefetch();
    await clickReload();
    await until("the refetch", () => after("freeze").includes("fetch"));
    // Frozen before the keep took the text, and still frozen while the page is being fetched: a key
    // typed after the keep and before the page is back is refused, never dropped.
    expect(calls.frozenAtKeep).toEqual([true]);
    expect(calls.order.slice(calls.order.indexOf("freeze"))).toEqual(["freeze", "keep", "fetch"]);
    expect(calls.frozen).toBe(true);
    await quiet();
    // Not retired yet: if the page doesn't come back, its saver must still count.
    expect(calls.order).not.toContain("retire");
    await refetch.release();
    await until("the reloaded editor", () => after("fetch").includes("mount:on disk"));
    const order = calls.order.slice(calls.order.indexOf("fetch"));
    expect(order).toContain("retire");
    expect(order.indexOf("retire")).toBeLessThan(order.indexOf("unmount"));
    await quiet();
    expect(calls.order).not.toContain("thaw");
  });

  it("#2dkakces: a refetch that fails gives the editor its input back, and its saver still counts", async () => {
    const refetch = holdRefetch();
    await clickReload();
    await until("the refetch", () => after("freeze").includes("fetch"));
    await refetch.fail();
    await until("the thaw", () => calls.order.includes("thaw"));
    await quiet();
    expect(calls.frozen).toBe(false);
    expect(calls.order).not.toContain("retire");
  });

  it("#2dkakces: opening another page while the Reload refetches gives the frozen editor its input back, retiring nothing", async () => {
    const refetch = holdRefetch();
    await clickReload();
    await until("the refetch", () => after("freeze").includes("fetch"));
    await act(async () => {
      window.location.hash = "#/Other";
      window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    });
    await until("the thaw", () => calls.order.includes("thaw"));
    await refetch.release();
    await until("the other page", () => calls.order.includes("mount:other page"));
    await quiet();
    expect(calls.order).not.toContain("retire");
  });

  it("#2dkakces: a keep that fails gives the editor its input back and retires nothing", async () => {
    calls.keepFails = true;
    await clickReload();
    await until("the thaw", () => calls.order.includes("thaw"));
    await quiet();
    expect(calls.order.slice(calls.order.indexOf("freeze"))).toEqual(["freeze", "keep", "thaw"]);
    expect(calls.frozen).toBe(false);
    expect(calls.order).not.toContain("retire");
  });
});
