import { describe, expect, it } from "vitest";
import {
  linkCode,
  linkCommitment,
  linkSharedKey,
  linkTranscript,
  openLinkPayload,
  sealLinkPayload,
} from "../src/index.js";

const v = {
  nPriv: "MC4CAQAwBQYDK2VuBCIEIAAAe+HAYMLrc9flfaagE8qdVLo167MjdRiFt6+5hFZ5",
  nPub: "2PFxt32UNxm+0i9bE0By5tq0+waOUeEQDOvhlBEfqgA=",
  ePriv: "MC4CAQAwBQYDK2VuBCIEIEBQ7SR+gzwQ7mf05nOORSDPQZwJRoTQNMXEiqPZc5R6",
  ePub: "Zjhy4DflIeBDxd24wqRw4KS4okZ47yILcx89qTPIom8=",
  nE: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
  nN: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=",
  commitment: "22f3b8a119d6a509c28816a6bbf14030b7a2105f6e836313be6d3c6b99bf75b4",
  transcript: "4fcb3a8226eeaa91112cb9e5918abcbb51804abe0bff912158ca07eef2f2d6e5",
  code: "144828",
};
const b64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));
const rid = "11111111-2222-3333-4444-555555555555";
const accountId = "account-ada";
const deviceId = "device-c";
const accountPrivatePkcs8 = b64("MC4CAQAwBQYDK2VuBCIEIOjZ4r+IelKCfOTkpEZyo9hTJ2poscAlFgNdSOKxAMpR");

describe("device-link fixed vector", () => {
  it("derives the commitment, transcript and six-digit code", async () => {
    const params = { rid, pkN: b64(v.nPub), pkE: b64(v.ePub), nN: b64(v.nN), nE: b64(v.nE) };
    const commitment = await linkCommitment(params);
    const transcript = await linkTranscript({ ...params, accountId, deviceId });
    expect(Buffer.from(commitment).toString("hex")).toBe(v.commitment);
    expect(Buffer.from(transcript).toString("hex")).toBe(v.transcript);
    expect(await linkCode(transcript)).toBe(v.code);
  });

  it("derives the same key on both sides and round-trips the payload", async () => {
    const params = { rid, pkN: b64(v.nPub), pkE: b64(v.ePub), nN: b64(v.nN), nE: b64(v.nE) };
    const transcript = await linkTranscript({ ...params, accountId, deviceId });
    const nPrivate = await crypto.subtle.importKey("pkcs8", b64(v.nPriv) as BufferSource, { name: "X25519" }, false, ["deriveBits"]);
    const ePrivate = await crypto.subtle.importKey("pkcs8", b64(v.ePriv) as BufferSource, { name: "X25519" }, false, ["deriveBits"]);
    const eKey = await linkSharedKey({ privateKey: ePrivate, peerPublicKey: b64(v.nPub), transcript });
    const nKey = await linkSharedKey({ privateKey: nPrivate, peerPublicKey: b64(v.ePub), transcript });
    const ct = await sealLinkPayload({ key: eKey, accountPrivatePkcs8, rid, accountId, deviceId });
    const plain = await openLinkPayload({ key: nKey, accountPrivatePkcs8, rid, accountId, deviceId, ct });
    expect(Buffer.from(plain)).toEqual(Buffer.from(accountPrivatePkcs8));
    // A different rid is a different AAD.
    await expect(openLinkPayload({ key: nKey, accountPrivatePkcs8, rid: "other", accountId, deviceId, ct })).rejects.toThrow();
  });
});
