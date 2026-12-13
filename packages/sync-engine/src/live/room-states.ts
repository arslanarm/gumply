/**
 * #2cfkvgw7: the room's states a device saw, as whole-content hashes of the page text.
 *
 * A device that leaves a live page hands the round the hashes of the room's texts it went through.
 * A version put off while the page was held (another device's commit of the room at its own leave)
 * whose text hash is one of them is an earlier state of the same room: an ancestor of what this
 * device now has, so the round merges from it rather than from the old base. Identity is the hash of
 * the whole text (guidelines §1.1), never a comparison of parts.
 *
 * The renderer hashes the room's serialized text; the round hashes a page file's text without its
 * properties. Both go through `roomTextKey`, so the two agree on what "the text" is.
 */
import { parseFrontmatter } from "@gumply/core";

/** At most this many states are kept per page; the newest win. */
export const MAX_ROOM_STATES = 4_096;

/** Pages whose states are kept at once; the page left longest ago goes first. */
export const MAX_ROOM_PAGES = 16;

const HASH = /^[0-9a-f]{64}$/;

/**
 * The states each page's room went through, as the last leave of that page reported them. A page
 * left again replaces its set: the later leave saw the earlier one's states too, if the room went on.
 */
export class RoomStates {
  private readonly byPath = new Map<string, ReadonlySet<string>>();

  /** Keeps only well-formed hashes, at most `MAX_ROOM_STATES` (the last ones). */
  set(path: string, hashes: readonly string[]): void {
    const kept = hashes.filter((hash) => HASH.test(hash)).slice(-MAX_ROOM_STATES);
    this.byPath.delete(path);
    if (kept.length === 0) return;
    this.byPath.set(path, new Set(kept));
    while (this.byPath.size > MAX_ROOM_PAGES) this.byPath.delete(this.byPath.keys().next().value!);
  }

  get(path: string): ReadonlySet<string> | undefined {
    return this.byPath.get(path);
  }
}

/** The page text both sides hash: line ends as `\n`, without the blank lines around it. */
export function roomTextKey(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

/** A page file's text (its properties left out), as `roomTextKey` gives it. */
export function pageTextKey(file: string): string {
  return roomTextKey(parseFrontmatter(file).content);
}
