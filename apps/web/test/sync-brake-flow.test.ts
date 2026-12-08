import { describe, expect, it } from "vitest";
import { createBrakeFlow, groupBrake } from "../src/lib/sync-brake-flow.js";

describe("U-3 brake flow", () => {
  it("groups renames into one row with their files", () => {
    const groups = groupBrake([
      { fileId: "1", path: "A.md", action: "move", device: "Laptop" },
      { fileId: "2", path: "B.md", action: "move", device: "Laptop" },
      { fileId: "3", path: "C.md", action: "delete", device: "Desk" },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.paths).toEqual(["A.md", "B.md"]);
  });

  it("review reads items and each action sends its command", async () => {
    const calls: string[] = [];
    const flow = createBrakeFlow(async (command) => {
      calls.push(command);
      return command === "sync.brake.review" ? { brake: [{ fileId: "1", path: "A.md", action: "move", device: "L" }] } : undefined;
    });
    expect(await flow.review()).toHaveLength(1);
    await flow.continue();
    await flow.stop();
    await flow.resume();
    expect(calls).toEqual(["sync.brake.review", "sync.brake.continue", "sync.brake.stop", "sync.resume"]);
  });
});
