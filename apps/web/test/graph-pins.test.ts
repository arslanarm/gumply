import { describe, expect, it } from "vitest";
import { parsePins, serializePins } from "../src/graph/graph-pins.js";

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
