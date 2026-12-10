import { afterEach, describe, expect, it } from "vitest";
import { parsePins, serializePins } from "../src/graph/graph-pins.js";
import {
  applyMovesFeed,
  movePinIds,
  nextCursor,
  onPinsCarried,
  parseMovesFeed,
  pendingMoves,
  pinsStorageKey,
  pruneMissingPins,
  type MovesFeed,
} from "../src/lib/graph-pins-store.js";

// #9ig2rdw5: pinned pages' stored form. Synthetic ids only.
describe("graph pins: stored form", () => {
  it("round-trips, rounded to a tenth of a unit", () => {
    const pins = new Map([
      ["Garden/Basil", [12.345, -40.06] as const],
      ["Notes/Plan", [0, 7] as const],
    ]);
    const back = parsePins(serializePins(pins));
    expect([...back]).toEqual([
      ["Garden/Basil", [12.3, -40.1]],
      ["Notes/Plan", [0, 7]],
    ]);
    expect(JSON.parse(serializePins(pins)).version).toBe(1);
  });

  it("ignores a missing, corrupt or odd file and skips bad entries, never throws", () => {
    expect(parsePins(null).size).toBe(0);
    expect(parsePins("{not json").size).toBe(0);
    expect(parsePins("[]").size).toBe(0);
    expect(parsePins(JSON.stringify({ version: 1, pins: "nope" })).size).toBe(0);
    const mixed = parsePins(
      JSON.stringify({ version: 1, pins: { ok: [1, 2], short: [1], text: ["1", 2], inf: [1, null], three: [1, 2, 3] } }),
    );
    expect([...mixed.keys()]).toEqual(["ok"]);
  });
});

describe("graph pins: a rename or move carries them (@lead, @opus-editor)", () => {
  const pins = () =>
    new Map<string, readonly [number, number]>([
      ["Garden", [0, 0]],
      ["Garden/Basil", [10, 20]],
      ["Garden/Basil/Notes", [11, 21]],
      ["Gardening", [5, 5]],
      ["Kitchen/Soup", [1, 2]],
    ]);

  it("a renamed page keeps its pin under its new id", () => {
    const moved = pins();
    expect(movePinIds(moved, "Kitchen/Soup", "Kitchen/Broth")).toBe(true);
    expect(moved.get("Kitchen/Broth")).toEqual([1, 2]);
    expect(moved.has("Kitchen/Soup")).toBe(false);
  });

  it("a moved folder page takes its sub-pages' pins along; a name that only starts the same is left alone", () => {
    const moved = pins();
    expect(movePinIds(moved, "Garden", "Outdoors/Garden")).toBe(true);
    expect([...moved.keys()].sort()).toEqual(["Gardening", "Kitchen/Soup", "Outdoors/Garden", "Outdoors/Garden/Basil", "Outdoors/Garden/Basil/Notes"]);
    expect(moved.get("Outdoors/Garden/Basil")).toEqual([10, 20]);
  });

  it("nothing pinned there, or the same id: nothing changes", () => {
    const same = pins();
    expect(movePinIds(same, "Reading", "Books")).toBe(false);
    expect(movePinIds(same, "Garden", "Garden")).toBe(false);
    expect(same).toEqual(pins());
  });
});

// #g2zntfs8: a pin whose page is gone (deleted, renamed outside Gumply) is
// orphaned; it must be dropped quietly, not counted in "N pages pinned".
describe("graph pins: only live pages count", () => {
  it("drops pins whose page no longer exists, keeping the live ones", () => {
    const pins = new Map<string, readonly [number, number]>([
      ["Gamma", [1, 1]],
      ["PinNotes", [2, 2]],
      ["Kept", [3, 3]],
    ]);
    const removed = pruneMissingPins(pins, (id) => id === "Kept");
    expect(removed).toBe(2);
    expect([...pins.keys()]).toEqual(["Kept"]);
  });

  it("keeps tag and attachment nodes, which aren't vault pages", () => {
    const tag = "\u0001tag:garden";
    const file = "\u0001file:attachments/photo.png";
    const pins = new Map<string, readonly [number, number]>([
      [tag, [1, 1]],
      [file, [2, 2]],
      ["Gone", [3, 3]],
    ]);
    expect(pruneMissingPins(pins, () => false)).toBe(1);
    expect([...pins.keys()]).toEqual([tag, file]);
  });

  it("keeps a pinned ghost while its unresolved link is still there (#g2zntfs8 review)", () => {
    const ghost = "ghost:future note";
    const pins = new Map<string, readonly [number, number]>([
      [ghost, [1, 2]],
      ["Gone", [3, 4]],
    ]);
    expect(pruneMissingPins(pins, (id) => id === ghost)).toBe(1);
    expect([...pins.keys()]).toEqual([ghost]);
  });

  it("is quiet when everything still exists", () => {
    const pins = new Map([["Here", [0, 0] as const]]);
    expect(pruneMissingPins(pins, () => true)).toBe(0);
    expect(pins.size).toBe(1);
  });
});

// #h6pzsd34: renames and moves the app did not make itself, from `X-Gumply-Moves`.
describe("graph pins: the server's moves feed", () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  const feed = (boot: string, moves: Array<[number, "rename" | "move" | "recreated", string, string]>): MovesFeed => ({
    boot,
    moves: moves.map(([seq, event, from, id]) => ({ seq, event, from, id })),
  });

  const fakeStorage = (): Map<string, string> => {
    const store = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    };
    return store;
  };

  it("parses the header, sorts by seq, and treats a broken one as no moves", () => {
    const ok = parseMovesFeed(encodeURIComponent(JSON.stringify({ boot: "b1", moves: [
      { seq: 2, event: "move", from: "B", id: "C" },
      { seq: 1, event: "rename", from: "A", id: "B" },
      { seq: 3, event: "recreated", from: "X", id: "X" },
    ] })))!;
    expect(ok.boot).toBe("b1");
    expect(ok.moves.map((move) => move.seq)).toEqual([1, 2, 3]);

    expect(parseMovesFeed(null)).toBeNull();
    expect(parseMovesFeed("%")).toBeNull();
    expect(parseMovesFeed(encodeURIComponent("[]"))).toBeNull();
    expect(parseMovesFeed(encodeURIComponent(JSON.stringify({ moves: [] })))).toBeNull();
    // Bad entries are skipped, good ones kept.
    const mixed = parseMovesFeed(encodeURIComponent(JSON.stringify({ boot: "b2", moves: [
      { seq: 1, event: "rename", from: "", id: "B" },
      { seq: 2, event: "delete", from: "A", id: "B" },
      { seq: 3, event: "rename", from: "A", id: "B" },
    ] })))!;
    expect(mixed.moves).toEqual([{ seq: 3, event: "rename", from: "A", id: "B" }]);
  });

  it("resumes after the last seq, ignores recreated, and starts over on a new boot", () => {
    const moves = feed("b1", [
      [1, "rename", "A", "B"],
      [2, "recreated", "A", "B"],
      [3, "move", "B", "C"],
    ]);
    expect(pendingMoves(moves, null).map((move) => move.seq)).toEqual([1, 3]);
    expect(pendingMoves(moves, { boot: "b1", lastSeq: 1 }).map((move) => move.seq)).toEqual([3]);
    expect(nextCursor(moves, { boot: "b1", lastSeq: 1 })).toEqual({ boot: "b1", lastSeq: 3 });
    // A skipped tail is not an error; the cursor still advances to the newest seen.
    expect(nextCursor(moves, { boot: "b1", lastSeq: 0 })).toEqual({ boot: "b1", lastSeq: 3 });
    // A restarted server has a new boot: everything it sends is applied once.
    expect(pendingMoves(feed("b2", [[1, "rename", "C", "D"]]), { boot: "b1", lastSeq: 3 })).toHaveLength(1);
  });

  it("applies a chain in order, once (a repeat, or a pin already gone, does nothing)", () => {
    fakeStorage();
    const seen: Array<[string, string]> = [];
    const stop = onPinsCarried((from, to) => seen.push([from, to]));
    try {
      const moves = feed("b1", [
        [1, "rename", "A", "B"],
        [2, "move", "B", "C"],
      ]);
      expect(applyMovesFeed(moves, "/vault")).toBe(2);
      expect(seen).toEqual([
        ["A", "B"],
        ["B", "C"],
      ]);
      // The same snapshot again is a no-op: the cursor remembers every seq.
      expect(applyMovesFeed(moves, "/vault")).toBe(0);
      expect(seen).toHaveLength(2);

      // Idempotent carry: no pin on `from` means nothing changes.
      const pins = new Map<string, readonly [number, number]>([["X", [0, 0]]]);
      expect(movePinIds(pins, "A", "B")).toBe(false);
      expect([...pins.keys()]).toEqual(["X"]);
    } finally {
      stop();
    }
  });

  it("carries a folder page's pin to every sub-page, through the moves feed", () => {
    const store = fakeStorage();
    const pins = new Map<string, readonly [number, number]>([
      ["Garden", [0, 0]],
      ["Garden/Basil", [1, 1]],
      ["Garden/Basil/Notes", [2, 2]],
    ]);
    const stop = onPinsCarried((from, to) => movePinIds(pins, from, to));
    try {
      applyMovesFeed(feed("b1", [[1, "move", "Garden", "Outdoors/Garden"]]), "/vault");
    } finally {
      stop();
    }
    expect([...pins.keys()].sort()).toEqual(["Outdoors/Garden", "Outdoors/Garden/Basil", "Outdoors/Garden/Basil/Notes"]);
    // The cursor is remembered per vault, so a reload resumes after the last move.
    expect(JSON.parse(store.get("gumply:graph-moves:/vault") ?? "null")).toEqual({ boot: "b1", lastSeq: 1 });
  });
});
