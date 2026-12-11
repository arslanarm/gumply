/**
 * #be89aezf: every dialog a Cmd+K command (or shortcut) opens closes on an Escape pressed the
 * moment it appears.
 *
 * A palette command runs inside a requestAnimationFrame, so its dialog is painted before React
 * runs passive effects; a listener attached in `useEffect` missed an Escape in that window
 * (#tc2swxvv). Each case renders without `act` (which would flush every effect) and presses
 * Escape from a MutationObserver, which runs right after React's commit and before passive
 * effects. With the listener back in `useEffect`, each case fails.
 */
import { createElement, Fragment, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupDom } from "./support/editor.js";
import { setLanguage } from "../src/i18n/index.js";
import { useEscape } from "../src/lib/use-escape.js";
import { ConfirmDialog } from "../src/components/ConfirmDialog.js";
import { ExportDialog } from "../src/components/ExportDialog.js";
import { HistoryDialog } from "../src/components/HistoryDialog.js";
import { HistorySettingsDialog } from "../src/components/HistorySettingsDialog.js";
import { McpSettingsDialog } from "../src/components/McpSettingsDialog.js";
import { NotionImportDialog } from "../src/components/NotionImportDialog.js";
import { SettingsMenu } from "../src/components/SettingsMenu.js";
import { ShortcutsDialog } from "../src/components/ShortcutsDialog.js";
import { SyncDialog } from "../src/components/SyncDialog.js";
import { TagRenameDialog } from "../src/components/TagRenameDialog.js";
import { TemplateGallery } from "../src/components/TemplateGallery.js";
import { UpdatesDialog } from "../src/components/UpdatesDialog.js";
import { DialogLoadError } from "../src/lazy-parts.js";
import { BrowserAccountDialog } from "../src/components/BrowserAccountDialog.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  setupDom();
  // useModal's focus step reads these; the shared jsdom setup leaves them out.
  const g = globalThis as unknown as Record<string, unknown>;
  g.HTMLInputElement = window.HTMLInputElement;
  // The browser account dialog reads its "shared computer" choice from storage when it opens.
  g.sessionStorage = window.sessionStorage;
  g.localStorage = window.localStorage;
  // Vite's build-time constant (false in production builds), read by the account dialog's sign-in setup.
  g.__GUMPLY_AUTH_OVERRIDES__ = false;
  g.CSS ??= { escape: (value: string) => value.replace(/["\\]/g, "\\$&") };
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  await setLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
});

/** Render `element`; press Escape right after the commit that first puts anything on screen. */
async function escapeOnFirstPaint(element: ReactElement): Promise<void> {
  const pressed = new Promise<void>((resolve) => {
    const observer = new MutationObserver(() => {
      if (container.childElementCount === 0) return;
      observer.disconnect();
      const target = (document.activeElement as HTMLElement | null) ?? document.body;
      target.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      resolve();
    });
    observer.observe(container, { childList: true, subtree: true });
  });
  root.render(element);
  await pressed;
}

const page = { id: "Trip plan", title: "Trip plan", kind: "page", path: "Trip plan.md" } as never;
const UPDATES = {
  kind: "nsis",
  mode: "notify",
  modes: ["notify", "off"],
  status: "idle",
  currentVersion: "1.1.0",
  version: null,
  releaseUrl: null,
  lastChecked: null,
  error: null,
  revision: 1,
} as never;

describe("Escape from the first paint (#be89aezf)", () => {
  it("useEscape is attached during the commit", async () => {
    let closed = 0;
    function Probe() {
      useEscape(() => { closed += 1; });
      return createElement("div", { "data-testid": "probe" });
    }
    await escapeOnFirstPaint(createElement(Probe));
    expect(closed).toBe(1);
  });

  it("useEscape: a disabled listener never runs; the default prevents the Escape's default", async () => {
    const calls: string[] = [];
    function Probe() {
      useEscape(() => calls.push("disabled"), { enabled: false });
      useEscape(() => calls.push("document"));
      return createElement("div");
    }
    await escapeOnFirstPaint(createElement(Probe));
    expect(calls).toEqual(["document"]);
    const event = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(calls).toEqual(["document", "document"]);
  });

  it("useEscape on the window in the capture phase runs first and can stop the Escape", async () => {
    const calls: string[] = [];
    // Registered before the dialog, on the document's capture phase: it must still run second.
    const onDocument = () => calls.push("document-capture");
    document.addEventListener("keydown", onDocument, true);
    try {
      function Probe() {
        useEscape(() => calls.push("window-capture"), { target: "window", capture: true, preventDefault: false, stopPropagation: true });
        return createElement("div");
      }
      await escapeOnFirstPaint(createElement(Probe));
      expect(calls).toEqual(["window-capture"]);
      const event = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    } finally {
      document.removeEventListener("keydown", onDocument, true);
    }
  });

  it("DialogLoadError leaves the Escape's default alone, as it always did", async () => {
    let closed = 0;
    await escapeOnFirstPaint(createElement(DialogLoadError, { onClose: () => { closed += 1; }, failure: { updated: false, retry: () => undefined } }));
    const event = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    expect(closed).toBe(2);
    expect(event.defaultPrevented).toBe(false);
  });

  it("a closed BrowserAccountDialog doesn't listen for Escape", async () => {
    let closed = 0;
    // The closed dialog renders nothing, so a marker beside it shows when React has committed:
    // Escape is pressed right after that commit, when a (wrongly) enabled listener would exist.
    await escapeOnFirstPaint(
      createElement(Fragment, null,
        createElement(BrowserAccountDialog, { open: false, onClose: () => { closed += 1; } }),
        createElement("div", { "data-testid": "committed" }),
      ),
    );
    expect(closed).toBe(0);
  });

  const cases: Array<[string, (close: () => void) => ReactElement]> = [
    ["BrowserAccountDialog", (close) => createElement(BrowserAccountDialog, { open: true, onClose: close })],
    ["DialogLoadError", (close) => createElement(DialogLoadError, { onClose: close, failure: { updated: false, retry: () => undefined } })],
    ["ConfirmDialog", (close) => createElement(ConfirmDialog, { heading: "Delete?", body: "Sure?", confirmLabel: "Delete", testId: "confirm", onCancel: close, onConfirm: () => undefined })],
    ["ExportDialog", (close) => createElement(ExportDialog, { title: "Trip plan", onExport: async () => undefined, onClose: close })],
    ["HistoryDialog", (close) => createElement(HistoryDialog, { target: page, pages: [page], onClose: close, onRestored: () => undefined })],
    ["HistorySettingsDialog", (close) => createElement(HistorySettingsDialog, { onClose: close })],
    ["McpSettingsDialog", (close) => createElement(McpSettingsDialog, { onClose: close } as never)],
    ["NotionImportDialog", (close) => createElement(NotionImportDialog, { target: null, onClose: close, onOpenFolder: () => undefined, onImported: () => undefined })],
    ["SettingsMenu", (close) => createElement(SettingsMenu, { open: true, onOpenChange: (open: boolean) => { if (!open) close(); } })],
    ["ShortcutsDialog", (close) => createElement(ShortcutsDialog, { onClose: close })],
    ["SyncDialog", (close) => createElement(SyncDialog, { state: { phase: "signed-out" } as never, onChange: () => undefined, onClose: close })],
    ["TagRenameDialog", (close) => createElement(TagRenameDialog, { tag: "trip", pages: [], count: 1, exists: () => false, onCancel: close, onRename: () => undefined } as never)],
    ["TemplateGallery", (close) => createElement(TemplateGallery, { onCancel: close, onSelect: () => undefined })],
    ["UpdatesDialog", (close) => createElement(UpdatesDialog, { state: UPDATES, onChange: () => undefined, onClose: close })],
  ];

  for (const [name, render] of cases) {
    it(`${name} closes on an Escape pressed as soon as it appears`, async () => {
      let closed = 0;
      await escapeOnFirstPaint(render(() => { closed += 1; }));
      expect(closed).toBe(1);
    });
  }
});
