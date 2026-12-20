import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { ApiRequestError } from "../src/api/client.js";
import { SaveStatus } from "../src/components/SaveStatus.js";
import { setLanguage } from "../src/i18n/index.js";
import { saveErrorReason } from "../src/lib/save-errors.js";
import { setupDom } from "./support/editor.js";

beforeAll(() => {
  setupDom();
  vi.stubGlobal("localStorage", window.localStorage);
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  document.body.replaceChildren();
  await setLanguage("en");
});

describe("#t8kz5pv7 dedicated Keep-mine copy failure message", () => {
  it("maps only the copy-failed reason and read-only to a dedicated save error reason", () => {
    expect(saveErrorReason(new ApiRequestError(422, "conflict_copy_kept_failed", { reason: "conflict-copy-kept-failed" }))).toBe("conflictCopyFailed");
    expect(saveErrorReason(new ApiRequestError(423, "read-only"))).toBe("readOnly");
    expect(saveErrorReason(new ApiRequestError(422, "other"))).toBeNull();
    expect(saveErrorReason(new Error("network"))).toBeNull();
  });

  it("names the failed visible copy in English and Russian in the save bar", async () => {
    for (const [lang, long, title] of [
      ["en", "Other version not copied —", "Couldn't keep a copy of the other version"],
      ["ru", "Копия другой версии не сохранена —", "Не удалось сохранить копию другой версии"],
    ] as const) {
      await setLanguage(lang);
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(createElement(SaveStatus, { state: "error", reason: "conflictCopyFailed" })));
      const status = container.querySelector<HTMLElement>('[data-testid="save-status"]')!;
      expect(status.textContent).toContain(long);
      expect(status.getAttribute("title")).toContain(title);
      expect(container.querySelector(".save-status-long")?.getAttribute("data-reason")).toBe("conflictCopyFailed");
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
