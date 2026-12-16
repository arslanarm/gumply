import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { setupDom } from "./support/editor.js";
import { BlockHeightCache, WINDOW_MARGIN_BLOCKS, WINDOW_PLACEHOLDER_CLASS, WINDOW_THRESHOLD_BLOCKS, Windowing, revealWindowIndex } from "../src/editor/windowing/index.js";
import { captureAnchor, restoreAnchor, windowKey } from "../src/editor/windowing/window-plugin.js";
import { SearchReveal, revealSearchMatch } from "../src/editor/search-reveal.js";

function blocks(count: number): string {
  return Array.from({ length: count }, (_, i) => `<p>Block ${i}</p>`).join("");
}

function mount(content: string, enabled = true): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  return new Editor({
    element,
    extensions: [StarterKit, SearchReveal, enabled ? Windowing.configure({ enabled: true }) : Windowing],
    content,
  });
}

beforeEach(() => {
  setupDom();
  const g = globalThis as unknown as Record<string, unknown>;
  g.getComputedStyle = window.getComputedStyle.bind(window);
  g.requestAnimationFrame = (run: FrameRequestCallback) => setTimeout(() => run(Date.now()), 0) as unknown as number;
  g.cancelAnimationFrame = (id: number) => clearTimeout(id);
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("windowed editor rendering", () => {
  it("is a true no-op while the flag is off, even above the threshold", () => {
    delete (globalThis as { __gumplyWindowingEnabled?: unknown }).__gumplyWindowingEnabled;
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS), false);
    try {
      expect(windowKey.getState(editor.state)).toBeUndefined();
      expect(editor.view.dom.querySelectorAll(`.${WINDOW_PLACEHOLDER_CLASS}`).length).toBe(0);
      expect(editor.view.dom.children.length).toBe(WINDOW_THRESHOLD_BLOCKS);
      expect(editor.view.dom.children[0]!.tagName).toBe("P");
      expect(editor.view.dom.children[WINDOW_THRESHOLD_BLOCKS - 1]!.textContent).toBe(`Block ${WINDOW_THRESHOLD_BLOCKS - 1}`);
      expect(editor.state.doc.childCount).toBe(WINDOW_THRESHOLD_BLOCKS);
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("leaves pages below the threshold untouched", () => {
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS - 1));
    try {
      expect(editor.state.doc.childCount).toBe(WINDOW_THRESHOLD_BLOCKS - 1);
      expect(windowKey.getState(editor.state)?.active).toBe(false);
      expect(editor.view.dom.querySelectorAll(`.${WINDOW_PLACEHOLDER_CLASS}`).length).toBe(0);
      expect(editor.getText()).toContain(`Block ${WINDOW_THRESHOLD_BLOCKS - 2}`);
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("renders off-window top-level blocks as placeholders while state and serialization stay whole", () => {
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS));
    try {
      expect(editor.state.doc.childCount).toBe(WINDOW_THRESHOLD_BLOCKS);
      expect(windowKey.getState(editor.state)?.active).toBe(true);
      const placeholders = editor.view.dom.querySelectorAll(`.${WINDOW_PLACEHOLDER_CLASS}`);
      expect(placeholders.length).toBeGreaterThan(0);
      expect(editor.view.dom.children[0]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(false);
      expect(editor.view.dom.children[WINDOW_THRESHOLD_BLOCKS - 1]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(true);
      expect(editor.state.doc.textContent).toContain(`Block ${WINDOW_THRESHOLD_BLOCKS - 1}`);
      expect(editor.getHTML()).toContain(`Block ${WINDOW_THRESHOLD_BLOCKS - 1}`);
      expect(editor.getText()).toContain(`Block ${WINDOW_THRESHOLD_BLOCKS - 1}`);
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("reveals a far block and keeps the selection block rendered", () => {
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS));
    try {
      const doc = editor.state.doc;
      let selectedPos = 1;
      for (let i = 0; i < 2; i += 1) selectedPos += doc.child(i).nodeSize;
      selectedPos += 2;
      editor.commands.setTextSelection(selectedPos);
      revealWindowIndex(editor.view, 4000);
      const state = windowKey.getState(editor.state);
      expect(state?.from).toBe(4000 - WINDOW_MARGIN_BLOCKS);
      expect(state?.to).toBe(4000 + WINDOW_MARGIN_BLOCKS + 1);
      expect(editor.view.dom.children[4000]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(false);
      expect(editor.view.dom.children[1]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(true);
      // The selected block 2 stays a real node view as a pinned island.
      expect(editor.view.dom.children[2]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(false);
      expect(editor.state.doc.textContent).toContain("Block 4000");
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("ignores and logs a mutation inside a placeholder without dropping text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS));
    try {
      const placeholder = editor.view.dom.children[WINDOW_THRESHOLD_BLOCKS - 1]!;
      placeholder.textContent = "browser injected";
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(warn.mock.calls.some((call) => String(call[0]).startsWith("[gumply window] window_placeholder_mutation"))).toBe(true);
      expect(editor.state.doc.textContent).toContain(`Block ${WINDOW_THRESHOLD_BLOCKS - 1}`);
      expect(editor.state.doc.textContent).not.toContain("browser injected");
      expect(editor.getHTML()).toContain(`Block ${WINDOW_THRESHOLD_BLOCKS - 1}`);
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("keeps select-all, delete and undo across the window working on the whole state", () => {
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS));
    try {
      editor.commands.selectAll();
      expect(editor.state.selection.to - editor.state.selection.from).toBeGreaterThan(10_000);
      // A select-all selection pins only its endpoint blocks real; the middle stays windowed.
      expect(editor.view.dom.querySelectorAll(`.${WINDOW_PLACEHOLDER_CLASS}`).length).toBeGreaterThan(0);
      editor.commands.deleteSelection();
      expect(editor.state.doc.childCount).toBe(1);
      expect(windowKey.getState(editor.state)?.active).toBe(false);
      expect(editor.getText().trim()).toBe("");
      editor.commands.undo();
      expect(editor.state.doc.childCount).toBe(WINDOW_THRESHOLD_BLOCKS);
      expect(editor.state.doc.textContent).toContain(`Block ${WINDOW_THRESHOLD_BLOCKS - 1}`);
      expect(editor.getHTML()).toContain(`Block ${WINDOW_THRESHOLD_BLOCKS - 1}`);
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("applies a remote replacement to a placeholder block and renders its new text when it enters the window", () => {
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS));
    try {
      const doc = editor.state.doc;
      let pos = 0;
      for (let i = 0; i < WINDOW_THRESHOLD_BLOCKS - 1; i += 1) pos += doc.child(i).nodeSize;
      const last = doc.child(WINDOW_THRESHOLD_BLOCKS - 1);
      const replacement = editor.schema.node("paragraph", null, [editor.schema.text("Remote edit on the last block")]);
      editor.view.dispatch(editor.state.tr.replaceWith(pos, pos + last.nodeSize, replacement));
      expect(editor.state.doc.textContent).toContain("Remote edit on the last block");
      // Still off-window: the placeholder has no text DOM.
      expect(editor.view.dom.children[WINDOW_THRESHOLD_BLOCKS - 1]!.textContent).toBe("");
      revealWindowIndex(editor.view, WINDOW_THRESHOLD_BLOCKS - 1);
      expect(editor.view.dom.children[WINDOW_THRESHOLD_BLOCKS - 1]!.textContent).toContain("Remote edit on the last block");
      expect(editor.state.doc.textContent).toContain("Remote edit on the last block");
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("supports drag-selection past the window and copy/cut across placeholders from state", () => {
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS));
    try {
      const doc = editor.state.doc;
      let from = 1;
      for (let i = 0; i < 100; i += 1) from += doc.child(i).nodeSize;
      let to = 0;
      for (let i = 0; i < 4000; i += 1) to += doc.child(i).nodeSize;
      editor.commands.setTextSelection({ from, to });
      expect(editor.state.selection.from).toBe(from);
      expect(editor.state.selection.to).toBe(to);
      expect(windowKey.getState(editor.state)?.pinFrom).toBe(100);
      expect(windowKey.getState(editor.state)?.pinTo).toBe(4000);
      // Both selection endpoints are real blocks; blocks between stay placeholders.
      expect(editor.view.dom.children[100]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(false);
      expect(editor.view.dom.children[4000]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(false);
      expect(editor.view.dom.children[1000]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(true);
      const slice = editor.state.doc.slice(from, to);
      const copied = slice.content.textBetween(0, slice.content.size, "\n");
      expect(copied).toContain("Block 100");
      expect(copied).toContain("Block 3999");
      editor.commands.deleteSelection();
      expect(editor.state.doc.textContent).not.toContain("Block 3999");
      expect(editor.state.doc.textContent).toContain("Block 4000");
      editor.commands.undo();
      expect(editor.state.doc.textContent).toContain("Block 3999");
      expect(editor.state.doc.childCount).toBe(WINDOW_THRESHOLD_BLOCKS);
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("restores the first visible block top after a window change using cached heights", () => {
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS));
    try {
      const children = Array.from(editor.view.dom.children) as HTMLElement[];
      const offsets = new Map<number, number>();
      children.forEach((child, i) => {
        offsets.set(i, i * 28);
        child.getBoundingClientRect = () => {
          const top = (offsets.get(i) ?? 0);
          return { top, bottom: top + 28, left: 0, right: 100, width: 100, height: 28, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
        };
      });
      const scroll = {
        top: 0,
        bottom: 400,
        scrollTop: 0,
        getBoundingClientRect: () => ({ top: 0, bottom: 400, left: 0, right: 100, width: 100, height: 400, x: 0, y: 0, toJSON: () => ({}) }),
      } as unknown as HTMLElement;
      const anchor = captureAnchor(editor.view, scroll);
      expect(anchor).not.toBeNull();
      expect(anchor!.index).toBe(0);
      // Simulate the layout correction moving the anchored block down by 12 px.
      offsets.set(0, 12);
      restoreAnchor(editor.view, scroll, anchor!);
      expect(scroll.scrollTop).toBe(12);
      // Selection pins keep a composing/caret block real while scrolling far away.
      let selectedPos = 1;
      for (let i = 0; i < 2; i += 1) selectedPos += editor.state.doc.child(i).nodeSize;
      editor.commands.setTextSelection(selectedPos);
      revealWindowIndex(editor.view, 4000);
      expect(editor.view.dom.children[2]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(false);
      expect(editor.view.dom.children[1000]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(true);
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("brings a far search target into the window before revealing and selecting it", () => {
    const editor = mount(blocks(WINDOW_THRESHOLD_BLOCKS));
    try {
      const doc = editor.state.doc;
      let lastStart = 1;
      for (let i = 0; i < WINDOW_THRESHOLD_BLOCKS - 1; i += 1) lastStart += doc.child(i).nodeSize;
      expect(revealSearchMatch(editor, "Block 4999")).toBe(true);
      expect(editor.view.dom.children[WINDOW_THRESHOLD_BLOCKS - 1]!.classList.contains(WINDOW_PLACEHOLDER_CLASS)).toBe(false);
      expect(editor.view.dom.children[WINDOW_THRESHOLD_BLOCKS - 1]!.textContent).toContain("Block 4999");
      expect(editor.state.selection.from).toBeGreaterThanOrEqual(lastStart);
      expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.from + 10, " ")).toBe("Block 4999");
      expect(editor.view.dom.querySelector('[data-testid="search-reveal"]')?.textContent).toBe("Block 4999");
    } finally {
      editor.destroy();
    }
  }, 30_000);

  it("caches measured heights and resets them when the editor width changes", () => {
    const editor = mount("<p>cache me</p>");
    try {
      const cache = new BlockHeightCache();
      const node = editor.state.doc.child(0);
      expect(cache.setWidth(600)).toBe(true);
      expect(cache.setWidth(600)).toBe(false);
      cache.set(node, 90, 600);
      expect(cache.get(node)).toEqual({ height: 90, width: 600 });
      expect(cache.estimate(node)).toBe(90);
      expect(cache.setWidth(700)).toBe(true);
      expect(cache.get(node)).toBeUndefined();
      expect(cache.estimate(node)).toBeGreaterThan(0);
    } finally {
      editor.destroy();
    }
  });
});
