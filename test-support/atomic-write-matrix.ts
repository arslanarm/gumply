/**
 * #q528r8s4 (docs/engineering.md §6): the one failure matrix for Gumply's whole-file replace. There
 * are three implementations of the same steps, and this suite runs on each so they can't drift
 * apart:
 * - the sync engine's `atomicWrite` (`packages/sync-engine/src/fs-retry.ts`), run from
 *   `apps/desktop/test/sync/atomic-write.test.ts`;
 * - the server's `writeAtomic`, Node's steps (`apps/server/src/temp-files.ts`), run from
 *   `apps/server/test/atomic-writer.test.ts`;
 * - the server's `writeAtomic` in the browser Worker (`apps/web/src/engine/atomic-writer.ts`), run
 *   from `apps/web/test/server-atomic-writer.test.ts`.
 *
 * Each test file supplies a harness: how to write, how to make one step fail, how to find temps.
 * Whatever step fails, the old file stays exactly as it was and no temp is left beside it.
 */
import { describe, expect, it } from "vitest";

/** The steps a host can fail at: the temp's open, its bytes, its flush, the rename. */
export type AtomicStep = "open" | "write" | "sync" | "rename";

export interface AtomicWriteHarness {
  /** Replace `file` through the helper under test. */
  write(file: string, data: string, options?: { beforeRename?: (temp: string) => Promise<void> }): Promise<void>;
  /** A fresh, empty folder for one test. */
  folder(): Promise<string>;
  /** Put `text` in `file` directly (not through the helper). */
  seed(file: string, text: string): Promise<void>;
  read(file: string): Promise<string>;
  /** The helper's own temp files in `dir`. */
  temps(dir: string): Promise<string[]>;
  /** Make the next writes fail at `step` (an EIO), until cleared with null. */
  failAt(step: AtomicStep | null): void;
  /**
   * Hosts that retry a rename Windows holds for a moment: refuse the next `times` renames with
   * EPERM, and say what the retry waited.
   */
  lockedRename?: { refuse(times: number): void; waits(): number[] };
  /** Hosts that flush the folder: whether it was flushed after the last rename. */
  folderFlushedAfterRename?(dir: string): boolean;
}

/** What the host has, known when the tests are declared (the browser has no open, flush or retry). */
export interface AtomicWriteHost {
  steps: readonly AtomicStep[];
  retriesLockedRename: boolean;
}

export function describeAtomicWriteMatrix(name: string, host: AtomicWriteHost, harness: () => AtomicWriteHarness): void {
  describe(`the atomic replace matrix (#q528r8s4): ${name}`, () => {
    it("replaces the file and leaves nothing else beside it", async () => {
      const h = harness();
      const dir = await h.folder();
      const file = `${dir}/state.json`;
      await h.seed(file, "old");
      await h.write(file, "new");
      expect(await h.read(file)).toBe("new");
      expect(await h.temps(dir)).toEqual([]);
      if (h.folderFlushedAfterRename) expect(h.folderFlushedAfterRename(dir)).toBe(true);
    });

    it("beforeRename sees the new bytes in the temp while the file is still the old one", async () => {
      const h = harness();
      const dir = await h.folder();
      const file = `${dir}/state.json`;
      await h.seed(file, "old");
      const seen: string[] = [];
      await h.write(file, "new", {
        beforeRename: async (temp) => {
          seen.push(await h.read(temp), await h.read(file));
        },
      });
      expect(seen).toEqual(["new", "old"]);
    });

    for (const step of host.steps) {
      it(`a failure at ${step} leaves the old file and no temp, and is thrown`, async () => {
        const h = harness();
        const dir = await h.folder();
        const file = `${dir}/state.json`;
        await h.seed(file, "old");
        h.failAt(step);
        try {
          await expect(h.write(file, "new")).rejects.toMatchObject({ code: "EIO" });
        } finally {
          h.failAt(null);
        }
        expect(await h.read(file)).toBe("old");
        expect(await h.temps(dir)).toEqual([]);
      });
    }

    it("a throw in beforeRename cancels the write: the old file and no temp", async () => {
      const h = harness();
      const dir = await h.folder();
      const file = `${dir}/state.json`;
      await h.seed(file, "old");
      await expect(h.write(file, "new", { beforeRename: async () => { throw new Error("killed"); } })).rejects.toThrow("killed");
      expect(await h.read(file)).toBe("old");
      expect(await h.temps(dir)).toEqual([]);
    });

    if (host.retriesLockedRename) it("a rename Windows refuses for a moment is tried again; refused for good, it gives up cleanly", async () => {
      const h = harness();
      if (!h.lockedRename) throw new Error("this host retries a locked rename: its harness must say how to lock one");
      const dir = await h.folder();
      const file = `${dir}/state.json`;
      await h.seed(file, "old");
      h.lockedRename.refuse(2);
      await h.write(file, "new");
      expect(await h.read(file)).toBe("new");
      expect(h.lockedRename.waits()).toEqual([100, 200]);
      h.lockedRename.refuse(99);
      await expect(h.write(file, "newer")).rejects.toMatchObject({ code: "EPERM" });
      expect(await h.read(file)).toBe("new");
      expect(await h.temps(dir)).toEqual([]);
    });
  });
}
