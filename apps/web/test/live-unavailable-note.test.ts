/** #vg7dsqx9: the full-room note has its own specific message; other unavailable causes keep the generic one. */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupDom } from "./support/editor.js";
import { LiveUnavailableNote } from "../src/editor/live/LiveUnavailableNote.js";
import { setLanguage } from "../src/i18n/index.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const unavailable = (detail: Record<string, unknown>) =>
  act(async () => {
    window.dispatchEvent(new CustomEvent("gumply:live-unavailable", { detail }));
  });

beforeEach(async () => {
  setupDom();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await setLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(LiveUnavailableNote, { pageId: "p" })));
});

afterEach(async () => {
  await setLanguage("en");
  await act(async () => root.unmount());
  container.remove();
});

describe("LiveUnavailableNote", () => {
  it("names a full live session and says the text is saved and syncs as usual", async () => {
    expect(container.querySelector('[data-testid="live-unavailable"]')).toBeNull();
    await unavailable({ pageId: "other", code: "live_session_full" });
    expect(container.querySelector('[data-testid="live-unavailable"]')).toBeNull();
    await unavailable({ pageId: "p", code: "live_session_full" });
    const note = container.querySelector('[data-testid="live-unavailable"]');
    expect(note?.textContent).toContain("live session is full");
    expect(note?.textContent).toContain("saved and syncs as usual");
  });

  it("keeps the generic unavailable note for other causes", async () => {
    await unavailable({ pageId: "p", code: "not_member" });
    expect(container.querySelector('[data-testid="live-unavailable"]')?.textContent).toBe(
      "Live editing is unavailable for this page. Your edits are saved normally.",
    );
    await unavailable({ pageId: "p", code: "live_session_full" });
    await unavailable({ pageId: "p" });
    expect(container.querySelector('[data-testid="live-unavailable"]')?.textContent).toBe(
      "Live editing is unavailable for this page. Your edits are saved normally.",
    );
  });

  it("has the Russian full-session and generic messages", async () => {
    await setLanguage("ru");
    await unavailable({ pageId: "p", code: "live_session_full" });
    expect(container.querySelector('[data-testid="live-unavailable"]')?.textContent).toContain("Живая сессия этой страницы заполнена");
    await unavailable({ pageId: "p" });
    expect(container.querySelector('[data-testid="live-unavailable"]')?.textContent).toBe(
      "Живое редактирование этой страницы недоступно. Изменения сохраняются как обычно.",
    );
  });
});
