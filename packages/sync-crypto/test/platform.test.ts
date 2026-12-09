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

describe("verifyEd25519", () => {
  it("accepts a real signature and rejects tampering, wrong keys and bad lengths", async () => {
    const { verifyEd25519 } = await import("../src/index.js");
    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const message = new TextEncoder().encode("gumply-device-session/v1\ntest");
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, message));

    expect(await verifyEd25519(publicKey, message, signature)).toBe(true);
    expect(await verifyEd25519(publicKey, new TextEncoder().encode("other"), signature)).toBe(false);

    const stranger = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const strangerKey = new Uint8Array(await crypto.subtle.exportKey("raw", stranger.publicKey));
    expect(await verifyEd25519(strangerKey, message, signature)).toBe(false);
    // A malformed key or signature is a false, never a throw.
    expect(await verifyEd25519(new Uint8Array(31), message, signature)).toBe(false);
    expect(await verifyEd25519(publicKey, message, new Uint8Array(10))).toBe(false);
  });
});
