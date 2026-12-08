/** The legacy envelope (no deviceWrapSecret) keeps the old PKCS#8 HKDF key. */
import { describe, expect, it } from "vitest";
import { fromBase64, toBase64 } from "@gumply/sync-crypto";
import type { SyncKeyMaterial } from "../../src/sync/keys-store.js";
import { deriveDeviceWrapKey } from "../../src/sync/setup.js";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "22222222-2222-4222-8222-222222222222";
const NONCE = new Uint8Array(12).map((_, i) => i);
const PLAINTEXT = new TextEncoder().encode("legacy envelope check");
const buf = (value: Uint8Array) => value as unknown as BufferSource;

function material(extra: Partial<SyncKeyMaterial> = {}): SyncKeyMaterial {
  return {
    version: 1,
    accountId: ACCOUNT_ID,
    deviceId: DEVICE_ID,
    deviceName: "laptop",
    devicePublicKey: toBase64(new Uint8Array(32).fill(1)),
    devicePrivatePkcs8: toBase64(new Uint8Array(32).fill(2)),
    deviceAuthPublicKey: toBase64(new Uint8Array(32).fill(3)),
    deviceAuthPrivatePkcs8: toBase64(new Uint8Array(32).fill(4)),
    setupConfirmed: true,
    ...extra,
  };
}

/** The pre-deviceWrapSecret formula: HKDF over the device PKCS#8 bytes. */
async function oldFormula(value: SyncKeyMaterial): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  const ikm = await crypto.subtle.importKey("raw", buf(fromBase64(value.devicePrivatePkcs8)), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: buf(encoder.encode("gumply-sync/device-wrap/v1/salt")),
      info: buf(encoder.encode(`gumply-sync/device-wrap/v1\n${value.accountId}\n${value.deviceId}`)),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function seal(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: buf(NONCE), tagLength: 128 }, key, buf(PLAINTEXT)),
  );
}

describe("device wrapping key derivation", () => {
  it("uses the old PKCS#8 HKDF key when no deviceWrapSecret exists", async () => {
    const value = material();
    const legacy = await deriveDeviceWrapKey(value);
    const old = await oldFormula(value);

    // Same key: one encrypts, the other decrypts.
    const cipher = await seal(old);
    const plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(NONCE), tagLength: 128 }, legacy, buf(cipher)),
    );
    expect(Array.from(plain)).toEqual(Array.from(PLAINTEXT));
  });

  it("uses the stored random secret instead when present", async () => {
    const value = material({ deviceWrapSecret: toBase64(new Uint8Array(32).fill(9)) });
    const withSecret = await deriveDeviceWrapKey(value);
    const old = await oldFormula(value);

    const cipher = await seal(old);
    await expect(crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(NONCE), tagLength: 128 }, withSecret, buf(cipher))).rejects.toThrow();
  });
});
