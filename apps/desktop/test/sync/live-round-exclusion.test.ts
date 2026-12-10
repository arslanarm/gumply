import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRuleHarness, text } from "./rules-harness.js";

describe("L-W1-6: a live page is excluded from rounds", () => {
  it("uploads other files and not the live page, then syncs it once released", async () => {
    const h = await createRuleHarness();
    const live = new Set<string>(["Live.md"]);
    try {
      const a = await h.device("A", { "Keep.md": "keep", "Live.md": "live" }, { excludePaths: () => live });
      const b = await h.device("B");

      await a.sync.run();
      await b.sync.run();

      expect(await text(join(b.root, "Keep.md"))).toBe("keep");
      expect(await text(join(b.root, "Live.md"))).toBeNull();

      // The session ends and releases the page; the next round syncs it.
      live.clear();
      await a.sync.run();
      await b.sync.run();
      expect(await text(join(b.root, "Live.md"))).toBe("live");
    } finally {
      await h.close();
    }
  }, 30000);
});
