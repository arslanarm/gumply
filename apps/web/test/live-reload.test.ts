import { describe, expect, it } from "vitest";
import { pageReloadAllowed } from "../src/lib/live-reload.js";

describe("L-E3b: the ordinary disk reload skips a live page (ruling a)", () => {
  it("does not reload a live page and does reload a non-live one", () => {
    expect(pageReloadAllowed("p1", (id) => id === "p1")).toBe(false);
    expect(pageReloadAllowed("p2", (id) => id === "p1")).toBe(true);
  });
});
