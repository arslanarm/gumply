import { describe, expect, it, vi } from "vitest";
import type { EngineFs } from "../src/platform-fs.js";

function fakeFs(): EngineFs {
  const missing = async () => {
    throw new Error("not used in this test");
  };
  return {
    mkdir: missing,
    open: missing,
    readdir: missing,
    readFile: missing,
    rename: missing,
    rm: missing,
    stat: missing,
    unlink: missing,
    writeFile: missing,
    lstat: missing,
    createReadStream: missing,
  } as unknown as EngineFs;
}

describe("browser entry installs the platform before first use", () => {
  it("works after installBrowserPlatform", async () => {
    vi.resetModules();
    const mod = await import("../src/browser.js");
    mod.installBrowserPlatform({ fs: fakeFs() });
    expect(mod.platform()).toBeTruthy();
    // A pure hashing call proves the crypto port is wired.
    const hex = mod.platform().crypto.createHash("sha256").update("abc").digest("hex");
    expect(hex).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("fails loudly on a first engine call without an install", async () => {
    vi.resetModules();
    const core = await import("../src/core.js");
    expect(() => core.platform()).toThrow(/no platform configured/);
    const fs = await import("../src/platform-fs.js");
    expect(() => fs.mkdir("/x")).toThrow(/no platform configured/);
  });
});
