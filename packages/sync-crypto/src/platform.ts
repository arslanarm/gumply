/**
 * Platform check for X25519 in WebCrypto.
 *
 * Checked on our platforms (2026-12-07): Node 22.23 and 24.22 use OpenSSL and
 * support X25519 `generateKey`/`deriveBits`. Electron 45.4.1 ships Chromium
 * 156, and Chromium has supported X25519 in WebCrypto since 133, so no
 * `@noble/curves` fallback is needed. `detectX25519` proves it at runtime; a
 * host that answers false must not enable sync.
 */

import { subtle } from "./env.js";

/** True when this WebCrypto can generate an X25519 pair and derive bits from it. */
export async function detectX25519(): Promise<boolean> {
  try {
    const pair = (await subtle().generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
    const raw = await subtle().exportKey("raw", pair.publicKey);
    const peer = await subtle().importKey("raw", raw, { name: "X25519" }, false, []);
    const bits = await subtle().deriveBits({ name: "X25519", public: peer }, pair.privateKey, 256);
    return bits.byteLength === 32;
  } catch {
    return false;
  }
}

/** Refuse to run sync when the platform cannot do X25519. */
export async function assertX25519(): Promise<void> {
  if (!(await detectX25519())) {
    throw new Error("this platform's WebCrypto has no X25519 support; sync cannot run");
  }
}

/**
 * True when `signature` is a valid Ed25519 signature of `message` under the raw
 * 32-byte `publicKey`. A malformed key or signature yields false, never a throw.
 * Shared by the sync server and the open test server so the device-session
 * check has one implementation.
 */
export async function verifyEd25519(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  try {
    const key = await subtle().importKey("raw", publicKey as unknown as ArrayBuffer, { name: "Ed25519" }, false, [
      "verify",
    ]);
    return await subtle().verify(
      { name: "Ed25519" },
      key,
      signature as unknown as ArrayBuffer,
      message as unknown as ArrayBuffer,
    );
  } catch {
    return false;
  }
}
