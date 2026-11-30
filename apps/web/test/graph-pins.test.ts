import { describe, expect, it } from "vitest";
import { parsePins, serializePins } from "../src/graph/graph-pins.js";
import { movePinIds, pruneMissingPins } from "../src/lib/graph-pins-store.js";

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
