/** L-U1: the header line renders and updates from presence events. */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupDom } from "./support/editor.js";
import { LiveWith } from "../src/editor/live/LiveWith.js";
import { setLanguage } from "../src/i18n/index.js";
import { rememberPeers } from "../src/editor/live/live-presence-core.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const presence = (pageId: string, peers: Array<{ id: string; name: string }>) => {
  rememberPeers(pageId, peers);
  window.dispatchEvent(new CustomEvent("gumply:live-peers", { detail: { pageId, peers } }));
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

describe("L-U1 LiveWith", () => {
  it("shows the line for this page, ignores other pages and clears on []", async () => {
    await act(async () => root.render(createElement(LiveWith, { pageId: "page-a" })));
    expect(container.querySelector('[data-testid="live-with"]')).toBeNull();

    await act(async () => presence("page-b", [{ id: "b", name: "Desktop" }]));
    expect(container.querySelector('[data-testid="live-with"]')).toBeNull();

    // A peer joined but awareness (the only authoritative name) has not arrived.
    await act(async () => presence("page-a", [{ id: "x", name: "" }]));
    expect(container.querySelector('[data-testid="live-with"]')?.textContent).toBe("Live with another device");

    await act(async () => presence("page-a", [{ id: "a", name: "Laptop" }, { id: "b", name: "Desktop" }]));
    const line = container.querySelector('[data-testid="live-with"]');
    expect(line?.textContent).toBe("Live with Laptop and 1 more");
    expect(line?.getAttribute("role")).toBe("status");
    expect(document.activeElement).not.toBe(line);

    await act(async () => presence("page-a", []));
    expect(container.querySelector('[data-testid="live-with"]')).toBeNull();
  });

  it("a header mounted after the event already shows the remembered peers", async () => {
    await act(async () => presence("page-c", [{ id: "c", name: "Phone" }]));
    await act(async () => root.render(createElement(LiveWith, { pageId: "page-c" })));
    expect(container.querySelector('[data-testid="live-with"]')?.textContent).toBe("Live with Phone");
  });
});
