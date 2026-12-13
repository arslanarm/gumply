/**
 * #2cfkvgw7: what the live wiring keeps of the room states closing pages report.
 */
import { describe, expect, it } from "vitest";
import { MAX_ROOM_PAGES, MAX_ROOM_STATES, pageTextKey, RoomStates, roomTextKey } from "@gumply/sync-engine/live/room-states";

const hash = (n: number) => n.toString(16).padStart(64, "0");

describe("RoomStates", () => {
  it("keeps only sha256 hex hashes", () => {
    const states = new RoomStates();
    states.set("P.md", [hash(1), "A".repeat(64), hash(2).slice(1), "x", hash(3)]);
    expect([...states.get("P.md")!]).toEqual([hash(1), hash(3)]);
  });

  it("keeps the last MAX_ROOM_STATES of a page", () => {
    const states = new RoomStates();
    states.set("P.md", Array.from({ length: MAX_ROOM_STATES + 2 }, (_, i) => hash(i)));
    const kept = states.get("P.md")!;
    expect(kept.size).toBe(MAX_ROOM_STATES);
    expect(kept.has(hash(0))).toBe(false);
    expect(kept.has(hash(MAX_ROOM_STATES + 1))).toBe(true);
  });

  it("a later leave of a page replaces its states; one with none clears them", () => {
    const states = new RoomStates();
    states.set("P.md", [hash(1)]);
    states.set("P.md", [hash(2)]);
    expect([...states.get("P.md")!]).toEqual([hash(2)]);
    states.set("P.md", []);
    expect(states.get("P.md")).toBeUndefined();
  });

  it("keeps MAX_ROOM_PAGES pages, dropping the one left longest ago", () => {
    const states = new RoomStates();
    for (let i = 0; i <= MAX_ROOM_PAGES; i += 1) states.set(`P${i}.md`, [hash(i)]);
    expect(states.get("P0.md")).toBeUndefined();
    expect(states.get("P1.md")).toBeDefined();
    // Leaving P1 again makes it the newest: the next page drops P2.
    states.set("P1.md", [hash(100)]);
    states.set("Q.md", [hash(101)]);
    expect(states.get("P1.md")).toBeDefined();
    expect(states.get("P2.md")).toBeUndefined();
  });

  it("a page file's text key leaves the properties and the blank lines around the text out", () => {
    expect(pageTextKey("---\ntags: [x]\nupdated: 2026-12-13T10:00:00.000Z\n---\n\nOne.\r\n\r\nTwo.\n\n")).toBe(roomTextKey("One.\n\nTwo."));
    expect(pageTextKey("One.\n\nTwo.\n")).toBe("One.\n\nTwo.");
  });
});
