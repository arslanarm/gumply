/**
 * #tc2swxvv: Escape closes the export dialog from the moment it is on screen.
 *
 * Opened from a Cmd+K command (inside a requestAnimationFrame), the dialog is painted before
 * React runs its passive effects, so an Escape pressed right away was lost when the listener was
 * attached in `useEffect`. This test renders without `act` (which would flush every effect) and
 * presses Escape as soon as the dialog is in the DOM, before passive effects can run.
 */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setupDom } from "./support/editor.js";
import { ExportDialog } from "../src/components/ExportDialog.js";
import { setLanguage } from "../src/i18n/index.js";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  setupDom();
  // useModal's focus step reads these; the shared jsdom setup leaves them out. Without them the
  // focus microtask threw an unhandled ReferenceError, which made the full `npm test` exit 1.
  const g = globalThis as unknown as Record<string, unknown>;
  g.HTMLInputElement = window.HTMLInputElement;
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

describe("export dialog Escape (#tc2swxvv)", () => {
  it("closes on an Escape pressed as soon as the dialog appears", async () => {
    let closed = 0;
    const pressed = new Promise<void>((resolve) => {
      // A MutationObserver runs right after React's commit, before passive effects.
      const observer = new MutationObserver(() => {
        if (!container.querySelector('[data-testid="export-dialog"]')) return;
        observer.disconnect();
        const target = (document.activeElement as HTMLElement | null) ?? document.body;
        target.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        resolve();
      });
      observer.observe(container, { childList: true, subtree: true });
    });
    root.render(createElement(ExportDialog, { title: "Trip plan", onExport: async () => undefined, onClose: () => { closed += 1; } }));
    await pressed;
    expect(closed).toBe(1);
  });
});
