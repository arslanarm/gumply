import { describe, expect, it, vi } from "vitest";
import type { PageInkDocument } from "@gumply/core";
import { copyInkForDuplicate, copyInkForDuplicates } from "../src/lib/duplicate-ink.js";

const ink: PageInkDocument = { version: 1, strokes: [{ id: "s", width: 4, points: [[1, 2, 0.6]] }] };

describe("duplicate a note's ink", () => {
  it("saves the source's strokes on the copy", async () => {
    const saveInk = vi.fn(async () => undefined);
    const copied = await copyInkForDuplicate({ ink: async () => ink, saveInk }, "Original", "Original copy");
    expect(copied).toBe(true);
    expect(saveInk).toHaveBeenCalledWith("Original copy", ink);
  });

  it("does nothing for a page without ink", async () => {
    const saveInk = vi.fn(async () => undefined);
    expect(await copyInkForDuplicate({ ink: async () => ({ version: 1, strokes: [] }), saveInk }, "A", "B")).toBe(false);
    expect(saveInk).not.toHaveBeenCalled();
  });

  it("copies the ink of every remapped id (a page with sub-pages)", async () => {
    const saveInk = vi.fn(async () => undefined);
    const copies = await copyInkForDuplicates(
      { ink: async (id) => (id === "Plan/Notes" ? { version: 1, strokes: [] } : ink), saveInk },
      [
        { from: "Plan", to: "Plan copy" },
        { from: "Plan/Notes", to: "Plan copy/Notes" },
      ],
    );
    expect(copies).toBe(1);
    expect(saveInk).toHaveBeenCalledTimes(1);
    expect(saveInk).toHaveBeenCalledWith("Plan copy", ink);
  });

  it("never fails the duplicate when the sidecar can't be read or written", async () => {
    const saveInk = vi.fn(async () => {
      throw new Error("blocked");
    });
    expect(await copyInkForDuplicate({ ink: async () => ink, saveInk }, "A", "B")).toBe(false);
    expect(
      await copyInkForDuplicate({ ink: async () => Promise.reject(new Error("gone")), saveInk }, "A", "B"),
    ).toBe(false);
  });
});
