/**
 * #7d6eqecd (CI Linux desktop.spec.ts:916, N8): after a save conflict, Reload keeps the editor's
 * text in History ("Before reload") and loads the page from disk. The old editor's saver is then
 * moot: it must be retired before the editor goes, or since #pwr9v7dx its conflicted last write
 * counts as unsaved and quit asks "couldn't be saved". Through the real `App`; only the server API
 * and the editor are stubbed.
 */
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page, PageMeta } from "@gumply/core";
import { setupDom } from "./support/editor.js";

const calls = vi.hoisted(() => ({ order: [] as string[], kept: [] as unknown[] }));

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
  const known: Record<string, (...args: never[]) => Promise<unknown>> = {
    listPages: async () => {
      const { content: _content, ...meta } = note;
      return [meta];
    },
    getPage: async () => note,
    backlinks: async () => [],
    listTrash: async () => [],
    health: async () => ({ ok: true, vaultPath: "/vault", desktop: false }),
    keepUnsaved: async (_id: never, input: never) => {
      calls.order.push("keep");
      calls.kept.push(input);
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
const settle = () => act(async () => { for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });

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
  window.location.hash = "#/Note";
  const { App } = await import("../src/App.js");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(App)));
  await settle();
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe("#7d6eqecd: Reload after a save conflict", () => {
  it("keeps the text in History, then retires the old editor's saver before it goes", async () => {
    const reload = container.querySelector<HTMLButtonElement>('[data-testid="conflict-reload"]');
    expect(reload).not.toBeNull();
    await act(async () => { reload!.click(); });
    await settle();
    expect(calls.kept).toEqual([{ content: "mine" }]);
    const order = calls.order.slice(calls.order.indexOf("keep"));
    // Kept first; retired before the old editor unmounts for the reloaded one.
    expect(order.slice(0, 2)).toEqual(["keep", "retire"]);
    expect(order).toContain("unmount");
    expect(order.indexOf("retire")).toBeLessThan(order.indexOf("unmount"));
  });
});
