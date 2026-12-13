import { describe, expect, it } from "vitest";
import { testSaveDelay } from "../src/lib/e2e-seams.js";

describe("#5tuxvscu: the autosave delay seam", () => {
  it("is ignored unless the window runs in the e2e mode", () => {
    expect(testSaveDelay({ __gumplySaveDelayMs: 600_000 })).toEqual({});
    expect(testSaveDelay({ gumplyE2eSeams: "true", __gumplySaveDelayMs: 600_000 })).toEqual({});
    expect(testSaveDelay(undefined)).toEqual({});
  });

  it("sets the delay in the e2e mode", () => {
    expect(testSaveDelay({ gumplyE2eSeams: true, __gumplySaveDelayMs: 600_000 })).toEqual({ delay: 600_000 });
  });

  it("keeps the usual delay for a value that isn't a positive number", () => {
    for (const value of [undefined, 0, -5, "600000", Number.NaN]) {
      expect(testSaveDelay({ gumplyE2eSeams: true, __gumplySaveDelayMs: value })).toEqual({});
    }
  });
});
