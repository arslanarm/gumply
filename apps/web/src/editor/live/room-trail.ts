/**
 * #2cfkvgw7: the texts a live page's room went through on this device, for the sync round.
 *
 * Another device that leaves the room commits the room's text of that moment. While this device
 * still holds the page, its round puts that commit off; when this device leaves, the round compares
 * the put-off version with the hashes given here. One that is an earlier text of this room is the
 * merge base, not a side, and no conflict copy is made of it.
 *
 * Every update the room's doc takes is kept, in segments that each start from a saved state, so
 * that leaving replays the newest segment first (an earlier text the round meets is usually a
 * recent one) and stops at a time budget. Only the last few segments are kept.
 */
import * as Y from "yjs";
import { roomTextKey } from "@gumply/sync-engine/live/room-states";
import { sha256Hex } from "../raw-markdown/sha256.js";

/** Updates per segment; a new segment starts from the doc's state after this many. */
export const TRAIL_SEGMENT_UPDATES = 256;
/** Segments kept (the newest). */
export const TRAIL_SEGMENTS = 4;
/** How long leaving a page may spend on the hashes. */
export const TRAIL_BUDGET_MS = 250;

interface Segment {
  start: Uint8Array;
  updates: Uint8Array[];
}

export class RoomTrail {
  private readonly segments: Segment[];

  /** `start`: the doc's state when the trail begins, as an update. */
  constructor(start: Uint8Array) {
    this.segments = [{ start, updates: [] }];
  }

  /** An update the doc took (`doc` already has it). */
  record(doc: Y.Doc, update: Uint8Array): void {
    const last = this.segments[this.segments.length - 1]!;
    last.updates.push(update);
    if (last.updates.length < TRAIL_SEGMENT_UPDATES) return;
    this.segments.push({ start: Y.encodeStateAsUpdate(doc), updates: [] });
    while (this.segments.length > TRAIL_SEGMENTS) this.segments.shift();
  }

  /**
   * The hashes of the texts the room went through, newest segments first, as far as the budget
   * reaches. `serialize` gives the page text of a doc as the editor writes it. A text it can't
   * write ends the list there, logged: leaving the page must not fail for it.
   */
  states(serialize: (doc: Y.Doc) => string, budgetMs = TRAIL_BUDGET_MS, now: () => number = Date.now): string[] {
    const hashes: string[] = [];
    const deadline = now() + budgetMs;
    const hash = (doc: Y.Doc) => hashes.push(sha256Hex(roomTextKey(serialize(doc))));
    for (let index = this.segments.length - 1; index >= 0; index -= 1) {
      const segment = this.segments[index]!;
      const past = new Y.Doc();
      try {
        Y.applyUpdate(past, segment.start);
        hash(past);
        for (const update of segment.updates) {
          if (now() >= deadline) return hashes;
          Y.applyUpdate(past, update);
          hash(past);
        }
      } catch (error) {
        // A code only (docs/engineering.md §1.3): the round then merges as without the room's states.
        console.warn(`[live] live_room_states_failed:${error instanceof Error ? error.name : "unknown"}:${hashes.length}`);
        return hashes;
      } finally {
        past.destroy();
      }
      if (now() >= deadline) break;
    }
    return hashes;
  }
}
