import { describe, expect, it } from "vitest";
import { E2E_SEAMS_ARG, windowArguments } from "../src/e2e-seams.js";

describe("#5tuxvscu: the window's e2e seams", () => {
  it("are passed only to an unpackaged build in the e2e mode", () => {
    expect(windowArguments({ syncEnabled: false, isDev: true, env: { GUMPLY_SYNC_DEV: "1" } })).toEqual([E2E_SEAMS_ARG]);
  });

  it("are never passed to a packaged build, even with the e2e mode's variable set", () => {
    expect(windowArguments({ syncEnabled: true, isDev: false, env: { GUMPLY_SYNC_DEV: "1" } })).toEqual(["--gumply-sync-bridge"]);
  });

  it("are not passed to an unpackaged build outside the e2e mode", () => {
    expect(windowArguments({ syncEnabled: true, isDev: true, env: {} })).toEqual(["--gumply-sync-bridge"]);
    expect(windowArguments({ syncEnabled: false, isDev: true, env: { GUMPLY_SYNC_DEV: "0" } })).toEqual([]);
  });
});
