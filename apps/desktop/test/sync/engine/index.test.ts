import { mkdtemp, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BaseCache, emptyIndex, loadIndex, saveIndex, setHead, upsertRow } from "../../../src/sync/engine/local-index.js";

describe("local index and base cache", () => {
  it("round-trips rows with an NFD local path and an atomic save", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-index-"));
    try {
      const file = join(dir, "index");
      let data = upsertRow(emptyIndex(), {
        fileId: "f1",
        path: "Café.md",
        localPath: "Cafe\u0301.md",
        kind: "page",
        base: "h1",
        blobId: "b1",
        epoch: 1,
      });
      data = setHead(data, { seq: 3, frameHash: "hash3" });
      await saveIndex(file, data);
      const loaded = await loadIndex(file);
      expect(loaded.head).toEqual({ seq: 3, frameHash: "hash3" });
      expect(loaded.rows[0]).toMatchObject({ path: "Café.md", localPath: "Cafe\u0301.md", base: "h1" });
      expect(await readFile(file, "utf8")).toContain("\"v\":1");
      expect(await loadIndex(join(dir, "missing"))).toEqual(emptyIndex());

      // ±1-day mtimes/clock: the on-disk index and its decisions are unchanged.
      await utimes(file, new Date(Date.now() + 86_400_000), new Date(Date.now() + 86_400_000));
      expect(await loadIndex(file)).toEqual(loaded);
      await utimes(file, new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
      expect(await loadIndex(file)).toEqual(loaded);

      // On Linux/Windows an NFC local name must stay NFC (no duplicate file).
      let nfc = upsertRow(emptyIndex(), {
        fileId: "f2",
        path: "Café.md",
        localPath: "Café.md",
        kind: "page",
        base: "h2",
        blobId: "b2",
        epoch: 1,
      });
      nfc = setHead(nfc, { seq: 1, frameHash: "hash1" });
      await saveIndex(file, nfc);
      expect((await loadIndex(file)).rows[0]?.localPath).toBe("Café.md");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("stores only text-kind bases and prunes unreferenced ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-base-"));
    try {
      const cache = new BaseCache(dir);
      const bytes = new TextEncoder().encode("base bytes");
      const hash = await cache.put("page", bytes);
      expect(Array.from((await cache.get(hash))!)).toEqual(Array.from(bytes));
      expect(await cache.get("0".repeat(64))).toBeNull();
      await expect(cache.put("file", bytes)).rejects.toThrow(/base_not_text/);
      await cache.prune(new Set());
      expect(await cache.get(hash)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
