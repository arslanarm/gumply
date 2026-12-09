import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appendNotes, listNotes } from "../../src/sync/notes-store.js";

describe("U-4 came-back notes in app data", () => {
  it("keeps the same file from the same device when it comes back in a later round", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-notes-"));
    try {
      const note = { fileId: "f1", path: "A.md", device: "Laptop" };
      expect(await appendNotes(dir, "b1", 1, [note])).toHaveLength(1);
      expect(await appendNotes(dir, "b1", 2, [note])).toHaveLength(1);
      const all = await listNotes(dir, "b1");
      expect(all).toHaveLength(2);
      expect(new Set(all.map((item) => item.key)).size).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a corrupt non-array notes file reads as empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-notes-bad-"));
    try {
      await mkdir(join(dir, "b1"), { recursive: true });
      await writeFile(join(dir, "b1", "notes.json"), JSON.stringify({ not: "an array" }));
      expect(await listNotes(dir, "b1")).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
