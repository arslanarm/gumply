import { describe, expect, it } from "vitest";
import { assertX25519, detectX25519 } from "../src/index.js";

describe("platform X25519 check", () => {
  it("finds X25519 in the WebCrypto of our Node versions", async () => {
    expect(await detectX25519()).toBe(true);
  });

  it("does not throw when X25519 is available", async () => {
    await expect(assertX25519()).resolves.toBeUndefined();
  });
});
