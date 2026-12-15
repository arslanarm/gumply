/** L-U2: the live-state notes render and Compare asks the app for the copy. */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupDom } from "./support/editor.js";
import { LivePageStates } from "../src/editor/live/LivePageStates.js";
import { LiveUnavailableNote } from "../src/editor/live/LiveUnavailableNote.js";
import { liveCompareTarget } from "../src/editor/live/live-compare.js";
import { rememberLivePageState } from "../src/editor/live/live-presence-core.js";
import { setLanguage } from "../src/i18n/index.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const state = (pageId: string, detail: Record<string, unknown>) => {
  rememberLivePageState(pageId, {
    active: detail.active === true,
    offline: detail.offline === true,
    readOnly: detail.readOnly === true,
    connecting: detail.connecting === true,
    outside: detail.outside && typeof detail.outside === "object" ? detail.outside as { copyPath: string } : null,
  });
  window.dispatchEvent(new CustomEvent("gumply:live-page-state", { detail: { pageId, ...detail } }));
};

beforeEach(async () => {
  setupDom();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await setLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("L-U2 LivePageStates", () => {
  it("shows offline and read-only notes, and clears offline on online", async () => {
    await act(async () => root.render(createElement(LivePageStates, { pageId: "p" })));
    await act(async () => state("other", { offline: true }));
    expect(container.querySelector('[data-testid="live-offline"]')).toBeNull();
    await act(async () => state("p", { active: true, offline: true, readOnly: true }));
    expect(container.querySelector('[data-testid="live-outside"]')).toBeNull();
    expect(container.querySelector('[data-testid="live-offline"]')?.textContent).toContain("Live editing paused");
    expect(container.querySelector('[data-testid="live-read-only"]')?.textContent).toContain("You can only read");
    await act(async () => state("p", { offline: false, readOnly: true }));
    expect(container.querySelector('[data-testid="live-offline"]')).toBeNull();
  });

  it("#m4xra6w8: shows Connecting live… while waiting, and hides it once live or unavailable", async () => {
    await act(async () => root.render(createElement(LivePageStates, { pageId: "p" })));
    await act(async () => state("p", { connecting: true }));
    expect(container.querySelector('[data-testid="live-connecting"]')?.textContent).toContain("Connecting live");
    await act(async () => state("p", { active: true, connecting: false }));
    expect(container.querySelector('[data-testid="live-connecting"]')).toBeNull();
  });

  it("shows the outside banner and Compare emits the copy path", async () => {
    await act(async () => root.render(createElement(LivePageStates, { pageId: "p" })));
    await act(async () => state("p", { active: true, outside: { copyPath: "notes/copy.md" } }));
    expect(container.querySelector('[data-testid="live-outside"]')?.textContent).toContain("changed outside Gumply");
    const seen: Array<{ copyId?: string; copyPath?: string }> = [];
    const onCompare = (event: Event) => seen.push((event as CustomEvent<{ copyId?: string; copyPath?: string }>).detail);
    window.addEventListener("gumply:live-compare", onCompare);
    await act(async () => (container.querySelector('[data-testid="live-outside-compare"]') as HTMLButtonElement).click());
    expect(seen[0]).toEqual({ pageId: "p", copyPath: "notes/copy.md" });
    window.removeEventListener("gumply:live-compare", onCompare);
    await act(async () => state("p", { active: false }));
    expect(container.querySelector('[data-testid="live-outside"]')).toBeNull();
  });
});

describe("L-U2 LivePageStates mount", () => {
  it("a header mounted after the event shows the remembered state", async () => {
    await act(async () => state("late", { offline: true, readOnly: true }));
    await act(async () => root.render(createElement(LivePageStates, { pageId: "late" })));
    expect(container.querySelector('[data-testid="live-offline"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="live-read-only"]')).not.toBeNull();
  });
});

describe("L-U2 LivePageStates (ru)", () => {
  it("has Russian strings for every note", async () => {
    await setLanguage("ru");
    await act(async () => root.render(createElement(LivePageStates, { pageId: "p" })));
    await act(async () => state("p", { active: true, offline: true, readOnly: true, outside: { copyPath: "c.md" } }));
    expect(container.querySelector('[data-testid="live-offline"]')?.textContent).toContain("приостановлено");
    await act(async () => state("p", { active: true, connecting: true, readOnly: true, outside: { copyPath: "c.md" } }));
    expect(container.querySelector('[data-testid="live-connecting"]')?.textContent).toContain("Подключаемся");
    expect(container.querySelector('[data-testid="live-read-only"]')?.textContent).toContain("только для чтения");
    expect(container.querySelector('[data-testid="live-outside"]')?.textContent).toContain("вне Gumply");
    expect(container.querySelector('[data-testid="live-outside-compare"]')?.textContent).toBe("Сравнить");
    await setLanguage("en");
  });
});

describe("L-U2 Compare target", () => {
  it("opens the conflict copy when the event names it, else the open page", () => {
    const pages = [{ id: "page" }, { id: "page (conflict copy 2026-12-10)" }, { id: "notes/Plan" }];
    expect(liveCompareTarget(pages, pages[0]!, { copyId: "page (conflict copy 2026-12-10)" })?.id).toBe("page (conflict copy 2026-12-10)");
    expect(liveCompareTarget(pages, pages[0]!, { copyPath: "notes/Plan.md" })?.id).toBe("notes/Plan");
    expect(liveCompareTarget(pages, pages[0]!, {})?.id).toBe("page");
  });
});

describe("#5tuxvscu: the \"unavailable\" notice", () => {
  const unavailable = (pageId: string) => window.dispatchEvent(new CustomEvent("gumply:live-unavailable", { detail: { pageId } }));

  it("#icrzufn7: connecting hides unavailable; a failed retry shows it again", async () => {
    await act(async () => root.render(createElement(LiveUnavailableNote, { pageId: "p" })));
    await act(async () => unavailable("p"));
    expect(container.querySelector('[data-testid="live-unavailable"]')).not.toBeNull();
    await act(async () => state("p", { connecting: true }));
    expect(container.querySelector('[data-testid="live-unavailable"]')).toBeNull();
    await act(async () => unavailable("p"));
    expect(container.querySelector('[data-testid="live-unavailable"]')).not.toBeNull();
    await act(async () => state("p", { active: true, connecting: false }));
    expect(container.querySelector('[data-testid="live-unavailable"]')).toBeNull();
  });

  it("shows for its page only, and goes once the page is live again", async () => {
    await act(async () => root.render(createElement(LiveUnavailableNote, { pageId: "p" })));
    expect(container.querySelector('[data-testid="live-unavailable"]')).toBeNull();
    await act(async () => unavailable("other"));
    expect(container.querySelector('[data-testid="live-unavailable"]')).toBeNull();
    await act(async () => unavailable("p"));
    expect(container.querySelector('[data-testid="live-unavailable"]')?.textContent).toBe("Live editing is unavailable for this page. Your edits are saved normally.");
    // Another page going live changes nothing here; this page's does.
    await act(async () => state("other", { active: true }));
    expect(container.querySelector('[data-testid="live-unavailable"]')).not.toBeNull();
    await act(async () => state("p", { active: false, offline: true }));
    expect(container.querySelector('[data-testid="live-unavailable"]')).not.toBeNull();
    await act(async () => state("p", { active: true }));
    expect(container.querySelector('[data-testid="live-unavailable"]')).toBeNull();
  });
});
