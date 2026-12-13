/**
 * #2cfkvgw7: the room's texts a live page went through, hashed for the round when it leaves.
 */
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { roomTextKey } from "@gumply/sync-engine/live/room-states";
import { RoomTrail, TRAIL_SEGMENTS, TRAIL_SEGMENT_UPDATES } from "../src/editor/live/room-trail.js";
import { sha256Hex } from "../src/editor/raw-markdown/sha256.js";

const text = (doc: Y.Doc) => doc.getText("t").toString();
const hashOf = (value: string) => sha256Hex(roomTextKey(value));

/** A doc whose every insert is one update, with the trail recording it from its first state. */
function typing(count: number): { doc: Y.Doc; trail: RoomTrail } {
  const doc = new Y.Doc();
  let trail: RoomTrail | null = null;
  doc.on("update", (update: Uint8Array) => {
    if (trail) trail.record(doc, update);
    else trail = new RoomTrail(update);
  });
  doc.getText("t").insert(0, "x");
  for (let i = 0; i < count; i += 1) doc.getText("t").insert(doc.getText("t").length, String(i % 10));
  return { doc, trail: trail! };
}

describe("RoomTrail", () => {
  it("hashes every text the doc went through", () => {
    const { doc, trail } = typing(5);
    const states = trail.states(text);
    for (const seen of ["x", "x0", "x01", "x012", "x0123", "x01234"]) expect(states).toContain(hashOf(seen));
    expect(states).not.toContain(hashOf("x0124"));
    doc.destroy();
  });

  it("keeps only the newest segments, and gives the newest first", () => {
    const { doc, trail } = typing(TRAIL_SEGMENT_UPDATES * (TRAIL_SEGMENTS + 2));
    const states = trail.states(text, 60_000);
    // The latest text is in, and comes before any older one.
    const latest = hashOf(text(doc));
    expect(states).toContain(latest);
    expect(states.indexOf(latest)).toBeLessThan(states.indexOf(hashOf(text(doc).slice(0, -TRAIL_SEGMENT_UPDATES - 1))));
    // The first texts are gone with their segments.
    expect(states).not.toContain(hashOf("x0"));
    expect(states.length).toBeLessThanOrEqual(TRAIL_SEGMENTS * (TRAIL_SEGMENT_UPDATES + 1));
    doc.destroy();
  });

  it("stops at its time budget", () => {
    const { doc, trail } = typing(50);
    let clock = 0;
    const states = trail.states((target) => { clock += 1; return text(target); }, 10, () => clock);
    expect(states.length).toBeGreaterThan(0);
    expect(states.length).toBeLessThanOrEqual(11);
    doc.destroy();
  });
});

describe("RoomTrail, a text it can't write", () => {
  it("gives what it has so far, and leaving goes on", () => {
    const { doc, trail } = typing(3);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let calls = 0;
    const states = trail.states((target) => {
      calls += 1;
      if (calls === 3) throw new Error("unwritable");
      return text(target);
    });
    expect(states).toHaveLength(2);
    // Said, as a code and a count (no text).
    expect(warn.mock.calls).toEqual([["[live] live_room_states_failed:Error:2"]]);
    warn.mockRestore();
    doc.destroy();
  });
});
