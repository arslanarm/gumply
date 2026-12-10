import { describe, expect, it } from "vitest";
import { sha256Hex, sha256_128Hex } from "../src/editor/raw-markdown/sha256.js";

describe("synchronous sha256 (source fingerprint)", () => {
  it("matches the FIPS 180-4 vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("truncates to 128 bits (32 hex chars)", () => {
    expect(sha256_128Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223");
    expect(sha256_128Hex("abc")).toHaveLength(32);
  });
});
