import { describe, expect, it, vi } from "vitest";

/**
 * The test setup installs the Node platform for every file, so a missing
 * install would otherwise never surface. Reset the module graph and import the
 * platform fresh: the first engine call must fail loudly, not silently use a
 * default.
 */
describe("a missing platform install is loud", () => {
  it("throws on the first engine fs call in a fresh module graph", async () => {
    vi.resetModules();
    const platformModule = await import("../src/platform.js");
    expect(() => platformModule.platform()).toThrow(/no platform configured/);

    const fs = await import("../src/platform-fs.js");
    expect(() => fs.mkdir("/tmp/gumply")).toThrow(/no platform configured/);
  });
});
