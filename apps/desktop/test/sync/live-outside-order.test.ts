import { describe, expect, it } from "vitest";
import { applyOutsideFrontmatterOrdered } from "../../src/sync/live-outside-order.js";

describe("L-E3b: main's outside order (Must C2)", () => {
  it("flushes, writes, then publishes", async () => {
    const order: string[] = [];
    const applied = await applyOutsideFrontmatterOrdered({
      flush: async () => { order.push("flush"); },
      apply: async () => { order.push("apply"); return true; },
      publish: () => { order.push("publish"); },
    });
    expect(applied).toBe(true);
    expect(order).toEqual(["flush", "apply", "publish"]);
  });

  it("does not publish when nothing was applied", async () => {
    const order: string[] = [];
    await applyOutsideFrontmatterOrdered({
      flush: async () => { order.push("flush"); },
      apply: async () => { order.push("apply"); return false; },
      publish: () => { order.push("publish"); },
    });
    expect(order).toEqual(["flush", "apply"]);
  });
});
