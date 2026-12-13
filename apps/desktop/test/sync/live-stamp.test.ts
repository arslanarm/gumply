/**
 * #2cfkvgw7: the stamp a page committed from a live room carries, and what main keeps of the room a
 * page was left in.
 */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  includesState,
  keptStamp,
  LeftRooms,
  MAX_LEFT_ROOMS,
  MAX_ROOM_ID_CHARS,
  MAX_STATE_VECTOR_CHARS,
  pageTextKey,
  parseLeftReport,
  readStamp,
  roomTextKey,
  stampFor,
  type LeftRoom,
} from "@gumply/sync-engine/live/live-stamp";
import { entryFromPut, type Change } from "@gumply/sync-engine/types";

const hash = (n: number) => n.toString(16).padStart(64, "0");
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const docWith = (text: string, doc = new Y.Doc()) => {
  doc.getText("t").insert(doc.getText("t").length, text);
  return doc;
};
const room = (n: number, sv = Y.encodeStateVector(docWith("x"))): LeftRoom => ({ room: `room-${n}`, sv, hash: hash(n) });

describe("LeftRooms", () => {
  it("a later leave of a page replaces its room; one with none clears it", () => {
    const rooms = new LeftRooms();
    rooms.set("P.md", room(1));
    rooms.set("P.md", room(2));
    expect(rooms.get("P.md")?.room).toBe("room-2");
    rooms.set("P.md", null);
    expect(rooms.get("P.md")).toBeUndefined();
  });

  it("take gives a page's room once", () => {
    const rooms = new LeftRooms();
    rooms.set("P.md", room(1));
    expect(rooms.take("P.md")?.room).toBe("room-1");
    expect(rooms.take("P.md")).toBeUndefined();
    expect(rooms.get("P.md")).toBeUndefined();
  });

  it("keeps MAX_LEFT_ROOMS pages, dropping the one left longest ago", () => {
    const rooms = new LeftRooms();
    for (let i = 0; i <= MAX_LEFT_ROOMS; i += 1) rooms.set(`P${i}.md`, room(i));
    expect(rooms.get("P0.md")).toBeUndefined();
    expect(rooms.get("P1.md")).toBeDefined();
    // Leaving P1 again makes it the newest: the next page drops P2.
    rooms.set("P1.md", room(100));
    rooms.set("Q.md", room(101));
    expect(rooms.get("P1.md")).toBeDefined();
    expect(rooms.get("P2.md")).toBeUndefined();
  });
});

describe("the editor's report, leaving", () => {
  const sv = b64(Y.encodeStateVector(docWith("x")));

  it("is read only when well formed", () => {
    expect(parseLeftReport({ v: 1, sv, hash: hash(1) })).toEqual({ sv: new Uint8Array(Buffer.from(sv, "base64")), hash: hash(1) });
    for (const bad of [
      null,
      "x",
      { v: 2, sv, hash: hash(1) },
      { v: 1, sv, hash: "A".repeat(64) },
      { v: 1, sv, hash: hash(1).slice(1) },
      { v: 1, sv: 5, hash: hash(1) },
      { v: 1, sv: "not base64!", hash: hash(1) },
      { v: 1, sv: "A".repeat(MAX_STATE_VECTOR_CHARS + 4), hash: hash(1) },
      // Base64, but not a state vector Yjs can read.
      { v: 1, sv: b64(new Uint8Array([0xff])), hash: hash(1) },
    ]) {
      expect(parseLeftReport(bad)).toBeNull();
    }
  });
});

describe("the stamp", () => {
  it("is given only for the text the room wrote", () => {
    const left = room(1);
    expect(stampFor(left, hash(1))).toEqual({ v: 1, room: "room-1", sv: b64(left.sv), text: hash(1) });
    expect(stampFor(left, hash(2))).toBeUndefined();
    expect(stampFor(undefined, hash(1))).toBeUndefined();
  });

  it("is not given when its room id or state vector would be too long to read back", () => {
    expect(stampFor({ ...room(1), room: "r".repeat(MAX_ROOM_ID_CHARS + 1) }, hash(1))).toBeUndefined();
    // One client per update: a state vector past the limit. Read from the merged updates, not a doc
    // they are applied to one by one, which took seconds (a timeout under a full run's load).
    const updates = Array.from({ length: 3_000 }, () => Y.encodeStateAsUpdate(docWith("x")));
    const sv = Y.encodeStateVectorFromUpdate(Y.mergeUpdates(updates));
    expect(b64(sv).length).toBeGreaterThan(MAX_STATE_VECTOR_CHARS);
    expect(stampFor({ ...room(1), sv }, hash(1))).toBeUndefined();
  });

  it("reads back what it writes, and says why it can't read another", () => {
    const stamp = stampFor(room(1), hash(1))!;
    expect(readStamp(stamp)).toEqual({ stamp });
    expect(readStamp(undefined)).toBeNull();
    expect(readStamp({ ...stamp, v: 2 })).toEqual({ ignored: "unknown_version" });
    for (const bad of [null, "x", { ...stamp, v: "1" }, { ...stamp, room: "" }, { ...stamp, room: 5 }, { ...stamp, room: "r".repeat(MAX_ROOM_ID_CHARS + 1) }, { ...stamp, text: "x" }, { ...stamp, sv: "!" }]) {
      expect(readStamp(bad)).toEqual({ ignored: "malformed" });
    }
  });

  it("is kept on the manifest entry only as a small object", () => {
    const put: Extract<Change, { op: "put" }> = { op: "put", fileId: "f", path: "P.md", kind: "page", hash: hash(1), size: 1, blobId: "b", epoch: 1, base: null };
    const stamp = stampFor(room(1), hash(1))!;
    expect(entryFromPut({ ...put, live: stamp }).live).toEqual(stamp);
    expect(entryFromPut(put)).not.toHaveProperty("live");
    expect(keptStamp({ v: 9, whatever: true })).toEqual({ v: 9, whatever: true });
    for (const bad of [undefined, null, "x", 5, [stamp], { v: 1, sv: "A".repeat(MAX_STATE_VECTOR_CHARS + 1024) }]) expect(keptStamp(bad)).toBeUndefined();
  });
});

describe("a doc's state includes another's", () => {
  it("when every client of the other is as far along here", () => {
    const early = docWith("one");
    const earlySv = b64(Y.encodeStateVector(early));
    const later = new Y.Doc();
    Y.applyUpdate(later, Y.encodeStateAsUpdate(early));
    docWith(" two", later);
    expect(includesState(Y.encodeStateVector(later), earlySv)).toBe(true);
    expect(includesState(Y.encodeStateVector(early), earlySv)).toBe(true);
    // Behind on that client, or without it.
    expect(includesState(Y.encodeStateVector(early), b64(Y.encodeStateVector(later)))).toBe(false);
    expect(includesState(Y.encodeStateVector(docWith("x")), earlySv)).toBe(false);
    // One clock behind is behind.
    const oneMore = new Y.Doc();
    Y.applyUpdate(oneMore, Y.encodeStateAsUpdate(early));
    docWith("!", oneMore);
    expect(includesState(Y.encodeStateVector(early), b64(Y.encodeStateVector(oneMore)))).toBe(false);
  });
});

describe("the page text", () => {
  it("leaves the properties and the blank lines around the text out", () => {
    expect(pageTextKey("---\ntags: [x]\nupdated: 2026-12-13T10:00:00.000Z\n---\n\nOne.\r\n\r\nTwo.\n\n")).toBe(roomTextKey("One.\n\nTwo."));
    expect(pageTextKey("One.\n\nTwo.\n")).toBe("One.\n\nTwo.");
  });
});
