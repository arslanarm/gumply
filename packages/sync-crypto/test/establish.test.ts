import { describe, expect, it } from "vitest";
import { deviceEstablishResponse, establishResponsesEqual, serverEstablishResponse } from "../src/index.js";

const vector = {
  accountPrivatePkcs8: "MC4CAQAwBQYDK2VuBCIEIOjZ4r+IelKCfOTkpEZyo9hTJ2poscAlFgNdSOKxAMpR",
  accountPublicKey: "c3Ip8hg49zLK8syffBFrJE1+l0lNAXINwWLbK8iKglk=",
  serverPrivatePkcs8: "MC4CAQAwBQYDK2VuBCIEIPC2mWXtynLCUtphK1+fpSNZ04p1V7yy/+Ts4zIcbP1f",
  serverEphemeralPub: "wdm1zvhGJIMgQRaEh9Q4FLwxUmn+iBogsNtsPprNQGE=",
  nonce: Array.from({ length: 32 }, (_, i) => i),
  accountId: "account-ada",
  deviceId: "device-a",
  challengeId: "11111111-2222-3333-4444-555555555555",
  response: "8ed1a401e313023e584b84ac3abfc7ed491bc7f914e39efda8a079805963d9a9",
};

const b64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

describe("device establishment proof (fixed vector)", () => {
  it("client and server derive the same response", async () => {
    const params = {
      nonce: Uint8Array.from(vector.nonce),
      accountId: vector.accountId,
      deviceId: vector.deviceId,
      accountPublicKey: b64(vector.accountPublicKey),
      serverEphemeralPub: b64(vector.serverEphemeralPub),
      challengeId: vector.challengeId,
    };
    const accountPrivateKey = await crypto.subtle.importKey(
      "pkcs8",
      b64(vector.accountPrivatePkcs8) as BufferSource,
      { name: "X25519" },
      false,
      ["deriveBits"],
    );
    const serverEphemeralPrivateKey = await crypto.subtle.importKey(
      "pkcs8",
      b64(vector.serverPrivatePkcs8) as BufferSource,
      { name: "X25519" },
      false,
      ["deriveBits"],
    );
    const client = await deviceEstablishResponse({ ...params, accountPrivateKey });
    const server = await serverEstablishResponse({ ...params, serverEphemeralPrivateKey });
    expect(Buffer.from(client).toString("hex")).toBe(vector.response);
    expect(establishResponsesEqual(client, server)).toBe(true);
  });

  it("a different account key gives a different response", async () => {
    const other = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
    const params = {
      nonce: Uint8Array.from(vector.nonce),
      accountId: vector.accountId,
      deviceId: vector.deviceId,
      accountPublicKey: b64(vector.accountPublicKey),
      serverEphemeralPub: b64(vector.serverEphemeralPub),
      challengeId: vector.challengeId,
    };
    const client = await deviceEstablishResponse({ ...params, accountPrivateKey: other.privateKey });
    expect(Buffer.from(client).toString("hex")).not.toBe(vector.response);
  });
});
