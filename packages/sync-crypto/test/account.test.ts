import { describe, expect, it } from "vitest";
import {
  exportAccountPrivateKey,
  exportAccountPublicKey,
  generateAccountKeyPair,
  generateVaultKeyBytes,
  importAccountPrivateKey,
  importAccountPublicKey,
  unwrapVaultKey,
  wrapVaultKey,
  WRAPPED_VAULT_KEY_BYTES,
  type AccountKeyPair,
} from "../src/index.js";

const VAULT = "vault-test";
const EPOCH = 1;

function flip(bytes: Uint8Array, index: number): Uint8Array {
  const copy = bytes.slice();
  copy[index]! ^= 0x01;
  return copy;
}

async function wrapFor(
  sender: AccountKeyPair,
  recipient: AccountKeyPair,
  vaultKey: Uint8Array,
  overrides: { vaultId?: string; epoch?: number } = {},
): Promise<Uint8Array> {
  return wrapVaultKey({
    vaultKey,
    sender,
    recipientPublicKey: await exportAccountPublicKey(recipient),
    vaultId: overrides.vaultId ?? VAULT,
    epoch: overrides.epoch ?? EPOCH,
  });
}

describe("account keys and vault-key wrapping", () => {
  it("wraps a vault key to a member and unwraps the same bytes", async () => {
    const owner = await generateAccountKeyPair();
    const member = await generateAccountKeyPair();
    const vaultKey = generateVaultKeyBytes();

    const wrapped = await wrapFor(owner, member, vaultKey);
    expect(wrapped.length).toBe(WRAPPED_VAULT_KEY_BYTES);

    const got = await unwrapVaultKey({ wrapped, recipient: member, vaultId: VAULT, epoch: EPOCH });
    expect(Array.from(got)).toEqual(Array.from(vaultKey));
  });

  it("wraps a vault key to itself (the single-member case)", async () => {
    const owner = await generateAccountKeyPair();
    const vaultKey = generateVaultKeyBytes();
    const wrapped = await wrapFor(owner, owner, vaultKey);
    const got = await unwrapVaultKey({ wrapped, recipient: owner, vaultId: VAULT, epoch: EPOCH });
    expect(Array.from(got)).toEqual(Array.from(vaultKey));
  });

  it("wraps the same vault key to several members independently", async () => {
    const owner = await generateAccountKeyPair();
    const bob = await generateAccountKeyPair();
    const carol = await generateAccountKeyPair();
    const vaultKey = generateVaultKeyBytes();

    const toBob = await wrapFor(owner, bob, vaultKey);
    const toCarol = await wrapFor(owner, carol, vaultKey);

    expect(Array.from(await unwrapVaultKey({ wrapped: toBob, recipient: bob, vaultId: VAULT, epoch: EPOCH }))).toEqual(
      Array.from(vaultKey),
    );
    expect(Array.from(await unwrapVaultKey({ wrapped: toCarol, recipient: carol, vaultId: VAULT, epoch: EPOCH }))).toEqual(
      Array.from(vaultKey),
    );
    // A wrapping for Bob is not for Carol.
    await expect(unwrapVaultKey({ wrapped: toBob, recipient: carol, vaultId: VAULT, epoch: EPOCH })).rejects.toThrow();
  });

  it("binds the wrapping to the vault and the key epoch", async () => {
    const owner = await generateAccountKeyPair();
    const member = await generateAccountKeyPair();
    const vaultKey = generateVaultKeyBytes();
    const wrapped = await wrapFor(owner, member, vaultKey);

    await expect(
      unwrapVaultKey({ wrapped, recipient: member, vaultId: "other-vault", epoch: EPOCH }),
    ).rejects.toThrow();
    await expect(unwrapVaultKey({ wrapped, recipient: member, vaultId: VAULT, epoch: EPOCH + 1 })).rejects.toThrow();
  });

  it("refuses every tampered region of the wrapped blob", async () => {
    const owner = await generateAccountKeyPair();
    const member = await generateAccountKeyPair();
    const wrapped = await wrapFor(owner, member, generateVaultKeyBytes());

    for (const index of [0, 5, 40, wrapped.length - 1]) {
      await expect(
        unwrapVaultKey({ wrapped: flip(wrapped, index), recipient: member, vaultId: VAULT, epoch: EPOCH }),
      ).rejects.toThrow();
    }
    await expect(
      unwrapVaultKey({
        wrapped: wrapped.slice(0, wrapped.length - 1),
        recipient: member,
        vaultId: VAULT,
        epoch: EPOCH,
      }),
    ).rejects.toThrow(/length/);
  });

  it("exports and reimports the account private key", async () => {
    const owner = await generateAccountKeyPair();
    const member = await generateAccountKeyPair();
    const vaultKey = generateVaultKeyBytes();
    const wrapped = await wrapFor(owner, member, vaultKey);

    const pkcs8 = await exportAccountPrivateKey(member);
    const restored: AccountKeyPair = {
      publicKey: await importAccountPublicKey(await exportAccountPublicKey(member)),
      privateKey: await importAccountPrivateKey(pkcs8),
    };
    const got = await unwrapVaultKey({ wrapped, recipient: restored, vaultId: VAULT, epoch: EPOCH });
    expect(Array.from(got)).toEqual(Array.from(vaultKey));
  });

  it("validates inputs", async () => {
    const owner = await generateAccountKeyPair();
    await expect(
      wrapVaultKey({
        vaultKey: new Uint8Array(31),
        sender: owner,
        recipientPublicKey: await exportAccountPublicKey(owner),
        vaultId: VAULT,
        epoch: EPOCH,
      }),
    ).rejects.toThrow(/vault key/);
    await expect(
      wrapVaultKey({
        vaultKey: generateVaultKeyBytes(),
        sender: owner,
        recipientPublicKey: await exportAccountPublicKey(owner),
        vaultId: "",
        epoch: EPOCH,
      }),
    ).rejects.toThrow(/vaultId/);
    await expect(importAccountPublicKey(new Uint8Array(31))).rejects.toThrow(/public key/);
  });
});
