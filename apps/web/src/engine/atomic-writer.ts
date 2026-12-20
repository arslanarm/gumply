/**
 * #q528r8s4: the server's atomic replace in the browser Worker. memfs keeps the tree in memory and
 * mirrors each change into the `VaultStorageBackend` (OPFS or IndexedDB) on one ordered queue, so
 * the steps here are the temp's write, the site's `beforeRename`, then the rename: one backend write
 * and one backend move, as before. There is no fsync to make, of a file or a folder: memfs has none,
 * and the backend persists in order. Any failure up to and including the rename removes the temp and leaves the old
 * file as it was, as on Node. Node's steps: `nodeAtomicWriter` (`apps/server/src/temp-files.ts`);
 * one failure matrix for both and the sync engine's `atomicWrite`: `test-support/atomic-write-matrix.ts`.
 */
import { tempPathBeside, type AtomicWriter } from "../../../server/src/temp-files.js";
import { link, rename, rm, writeFile } from "./storage/fs-promises.js";

export const browserAtomicWriter: AtomicWriter = {
  async write(file, data, options) {
    const temp = tempPathBeside(file);
    try {
      await writeFile(temp, data);
      await options.beforeRename?.(temp);
      if (options.exclusive) await link(temp, file);
      else await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    if (options.exclusive) await rm(temp, { force: true }).catch(() => undefined);
  },
  async syncFolder() {
    // Nothing to flush (see above).
  },
};
