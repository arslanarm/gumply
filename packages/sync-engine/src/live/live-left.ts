/**
 * #fedvuk46: what a page's file held when this device left its live room, kept on disk with the
 * room's id.
 *
 * Coming back to the same room, this is the version the file and the room have in common. The
 * synced version can't be: rounds go on while the page is closed, and one that commits another
 * program's change makes the file look clean, so the room's text would replace the change.
 */
import { LiveDocStore } from "./live-doc.js";
import { equalBytes } from "../merge-support.js";

export interface LiveLeftDeps {
  dir: string;
  /** The file now, with the hash of Gumply's own last write to it; null when missing. */
  read(path: string): Promise<{ bytes: Uint8Array; hash: string; ownHash: string | undefined } | null>;
  /** The last bytes the session has accounted for, while the page is live. */
  accounted(path: string): Uint8Array | null;
}

export interface LiveLeft {
  save(info: { path: string; fileId: string; sessionId: string }): Promise<void>;
  /**
   * The version to compare the file with when joining this room, and whether the file has changed
   * since. Null when this device never left the room: then it has no such version.
   */
  compare(info: { path: string; fileId: string; sessionId: string }): Promise<{ base: Uint8Array; changed: boolean } | null>;
}

export function createLiveLeft(deps: LiveLeftDeps): LiveLeft {
  // A room lives as long as any device is in it, so the note has no age limit; one for another
  // room is of no use any more and goes when the page is opened.
  const storeFor = (fileId: string) => new LiveDocStore({ dir: deps.dir, pageKey: `${fileId}.left`, maxAgeMs: Infinity });
  return {
    async save({ path, fileId, sessionId }) {
      const accounted = deps.accounted(path);
      const read = await deps.read(path);
      // Another program's write after our last save isn't in the room: the version before it is.
      const bytes = read && read.hash === read.ownHash ? read.bytes : accounted;
      if (bytes) await storeFor(fileId).write(bytes, sessionId);
    },
    async compare({ path, fileId, sessionId }) {
      const store = storeFor(fileId);
      const note = await store.load();
      if (!note) return null;
      if (note.sessionId !== sessionId) {
        await store.delete();
        return null;
      }
      const read = await deps.read(path);
      return { base: note.state, changed: read === null || !equalBytes(read.bytes, note.state) };
    },
  };
}
