import { describe, expect, it } from "vitest";
import {
  ESTABLISH_NONCE_BYTES,
  ESTABLISH_PROOF_BYTES,
  computeEstablishmentProof,
  establishmentInfo,
  fromHex,
  generateAccountKeyPair,
  generateEstablishChallenge,
  importAccountPrivateKey,
  toHex,
  verifyEstablishmentProof,
} from "../src/index.js";

// Fixed X25519 key pairs for the vector (generated once; not used anywhere else).
const ACCOUNT_PKCS8 = fromHex(
  "302e020100300506032b656e04220420b8288760bb67753367587126f3a665f6b0f0fcb471d7c62be3b93af993c6567f",
);
const ACCOUNT_PUBLIC = fromHex("2bb4b184ca58cc4d96acdd27393c40413ae161362d86f41db4705da7cb8ec813");
const SERVER_PKCS8 = fromHex(
  "302e020100300506032b656e0422042068b1ffc0b4af2eec2ff524cc40fcbdd9c3518391c2ba78fde104c399e928227a",
);
const SERVER_PUBLIC = fromHex("7cb8356674c657b256228526c974191d144e9eafa4c42a69b6d1e5468f66b26e");
const NONCE = new Uint8Array(ESTABLISH_NONCE_BYTES).map((_, i) => i);
const ACCOUNT_ID = "account-ada";
const DEVICE_ID = "11111111-1111-4111-8111-111111111111";
const VECTOR_PROOF =
  "a792929dd090f3d47ca871e1cbd682f0c96fc99adc690e6f929a597f0553161b";

async function fixedProof(): Promise<Uint8Array> {
  return computeEstablishmentProof({
    accountPrivateKey: await importAccountPrivateKey(ACCOUNT_PKCS8),
    serverPublicKey: SERVER_PUBLIC,
    accountId: ACCOUNT_ID,
    deviceId: DEVICE_ID,
    nonce: NONCE,
  });
}

async function verify(overrides: Partial<Parameters<typeof verifyEstablishmentProof>[0]> = {}): Promise<boolean> {
  return verifyEstablishmentProof({
    serverPrivateKey: await importAccountPrivateKey(SERVER_PKCS8),
    accountPublicKey: ACCOUNT_PUBLIC,
    accountId: ACCOUNT_ID,
    deviceId: DEVICE_ID,
    nonce: NONCE,
    proof: await fixedProof(),
    ...overrides,
  });
}

describe("device establishment proof", () => {
  it("matches the fixed vector on the device and server sides", async () => {
    const proof = await fixedProof();
    expect(proof).toHaveLength(ESTABLISH_PROOF_BYTES);
    expect(toHex(proof)).toBe(VECTOR_PROOF);
    expect(await verify()).toBe(true);
  });

  it("round-trips a fresh challenge", async () => {
    const challenge = await generateEstablishChallenge();
    expect(challenge.serverPublicKey).toHaveLength(32);
    expect(challenge.nonce).toHaveLength(ESTABLISH_NONCE_BYTES);
    const pair = await generateAccountKeyPair();
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));

    const proof = await computeEstablishmentProof({
      accountPrivateKey: pair.privateKey,
      serverPublicKey: challenge.serverPublicKey,
      accountId: ACCOUNT_ID,
      deviceId: DEVICE_ID,
      nonce: challenge.nonce,
    });
    expect(
      await verifyEstablishmentProof({
        serverPrivateKey: challenge.serverPrivateKey,
        accountPublicKey: publicKey,
        accountId: ACCOUNT_ID,
        deviceId: DEVICE_ID,
        nonce: challenge.nonce,
        proof,
      }),
    ).toBe(true);
  });

  it("refuses a proof made with another account private key", async () => {
    const stranger = await generateAccountKeyPair();
    const proof = await computeEstablishmentProof({
      accountPrivateKey: stranger.privateKey,
      serverPublicKey: SERVER_PUBLIC,
      accountId: ACCOUNT_ID,
      deviceId: DEVICE_ID,
      nonce: NONCE,
    });
    expect(await verify({ proof })).toBe(false);
  });

  it("binds account, device and nonce", async () => {
    const proof = await fixedProof();
    expect(await verify({ proof, accountId: "account-other" })).toBe(false);
    expect(await verify({ proof, deviceId: "22222222-2222-4222-8222-222222222222" })).toBe(false);
    const nonce = NONCE.slice();
    nonce[0]! ^= 1;
    expect(await verify({ proof, nonce })).toBe(false);

    expect(
      toHex(establishmentInfo({ accountId: ACCOUNT_ID, deviceId: DEVICE_ID, nonce: NONCE })),
    ).not.toBe(
      toHex(establishmentInfo({ accountId: ACCOUNT_ID, deviceId: "22222222-2222-4222-8222-222222222222", nonce: NONCE })),
    );
  });

  it("refuses a tampered or wrong-length proof", async () => {
    const proof = await fixedProof();
    const tampered = proof.slice();
    tampered[0]! ^= 1;
    expect(await verify({ proof: tampered })).toBe(false);
    expect(await verify({ proof: proof.slice(0, 31) })).toBe(false);
  });

  it("validates its inputs", async () => {
    const pair = await generateAccountKeyPair();
    await expect(
      computeEstablishmentProof({
        accountPrivateKey: pair.privateKey,
        serverPublicKey: new Uint8Array(31),
        accountId: ACCOUNT_ID,
        deviceId: DEVICE_ID,
        nonce: NONCE,
      }),
    ).rejects.toThrow(/server public key/);
    await expect(
      computeEstablishmentProof({
        accountPrivateKey: pair.privateKey,
        serverPublicKey: SERVER_PUBLIC,
        accountId: "",
        deviceId: DEVICE_ID,
        nonce: NONCE,
      }),
    ).rejects.toThrow(/accountId/);
    await expect(
      computeEstablishmentProof({
        accountPrivateKey: pair.privateKey,
        serverPublicKey: SERVER_PUBLIC,
        accountId: ACCOUNT_ID,
        deviceId: DEVICE_ID,
        nonce: new Uint8Array(31),
      }),
    ).rejects.toThrow(/nonce/);
  });
});
