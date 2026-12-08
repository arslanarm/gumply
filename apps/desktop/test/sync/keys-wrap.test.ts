import { describe, expect, it } from "vitest";
import { exportAccountPrivateKey, generateAccountKeyPair } from "@gumply/sync-crypto";
import { deviceWrapKey } from "../../src/sync/setup.js";

const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const utf8 = (value: string) => new TextEncoder().encode(value);

describe("legacy device-wrap envelope", () => {
  it("a material without deviceWrapSecret keeps the old HKDF-over-PKCS#8 derivation", async () => {
    const pair = await generateAccountKeyPair();
    const pkcs8 = await exportAccountPrivateKey(pair);
    const legacy = {
      accountId: "account-ada",
      deviceId: "device-a",
      devicePrivatePkcs8: b64(pkcs8),
    };
    const key = await deviceWrapKey(legacy as never);

    // The pre-change formula, spelled out.
    const ikm = await crypto.subtle.importKey("raw", pkcs8 as BufferSource, "HKDF", false, ["deriveKey"]);
    const info = utf8(`gumply-sync/device-wrap/v1\n${legacy.accountId}\n${legacy.deviceId}`);
    const expected = await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: utf8("gumply-sync/device-wrap/v1/salt") as BufferSource,
        info: info as BufferSource,
      },
      ikm,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );

    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const plain = utf8("wrapped key bytes");
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, key, plain as BufferSource));
    const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce as BufferSource }, expected, cipher as BufferSource);
    expect(Buffer.from(opened)).toEqual(Buffer.from(plain));
  });
});
