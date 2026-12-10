import { describe, expect, it } from "vitest";
import "../src/node-platform.js";
import { configurePlatform, platform, resetPlatformForTests } from "../src/platform.js";

describe("platform installation", () => {
  it("refuses a second, different install and allows the same one again", () => {
    const installed = platform();
    expect(() => configurePlatform({ ...installed })).toThrow(/already configured/);
    // Re-installing the same object is a harmless no-op.
    expect(() => configurePlatform(installed)).not.toThrow();
    expect(platform()).toBe(installed);
  });

  it("resetPlatformForTests forgets the install (test-only)", () => {
    resetPlatformForTests();
    expect(() => platform()).toThrow(/no platform configured/);
  });
});
