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

/** Little-endian 32 bytes of a Curve25519 u-coordinate. */
function le32(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let rest = value;
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

// A point of order 8 on Curve25519 (one of the small-order points WebCrypto
// must refuse: its shared secret would be all zero).
const ORDER_8 = le32(325606250916557431795983626356110631294008115727848805560023387167927233504n);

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

async function unwrapFor(
  wrapped: Uint8Array,
  recipient: AccountKeyPair,
  trustedSender: AccountKeyPair,
  overrides: { vaultId?: string; epoch?: number } = {},
): Promise<Uint8Array> {
  return unwrapVaultKey({
    wrapped,
    recipient,
    trustedSenderPublicKey: await exportAccountPublicKey(trustedSender),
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

    const got = await unwrapFor(wrapped, member, owner);
    expect(Array.from(got)).toEqual(Array.from(vaultKey));
  });

  it("wraps a vault key to itself (the single-member case)", async () => {
    const owner = await generateAccountKeyPair();
    const vaultKey = generateVaultKeyBytes();
    const wrapped = await wrapFor(owner, owner, vaultKey);
    const got = await unwrapFor(wrapped, owner, owner);
    expect(Array.from(got)).toEqual(Array.from(vaultKey));
  });

  it("refuses a wrapping the trusted sender did not make", async () => {
    // A server with its own key pair wraps a vault key it chose to the member.
    const server = await generateAccountKeyPair();
    const member = await generateAccountKeyPair();
    const planted = await wrapFor(server, member, new Uint8Array(32).fill(0x41));

    // The member trusts the owner's key (or, in self-wrap, its own); the blob's
    // sender is the server, so it is refused before any ECDH.
    await expect(unwrapFor(planted, member, member)).rejects.toThrow(/untrusted sender/);
    await expect(unwrapFor(planted, member, await generateAccountKeyPair())).rejects.toThrow(/untrusted sender/);
  });

  it("wraps the same vault key to several members independently", async () => {
    const owner = await generateAccountKeyPair();
    const bob = await generateAccountKeyPair();
    const carol = await generateAccountKeyPair();
    const vaultKey = generateVaultKeyBytes();

    const toBob = await wrapFor(owner, bob, vaultKey);
    const toCarol = await wrapFor(owner, carol, vaultKey);

    expect(Array.from(await unwrapFor(toBob, bob, owner))).toEqual(Array.from(vaultKey));
    expect(Array.from(await unwrapFor(toCarol, carol, owner))).toEqual(Array.from(vaultKey));
    // A wrapping for Bob is not for Carol.
    await expect(unwrapFor(toBob, carol, owner)).rejects.toThrow();
  });

  it("binds the wrapping to the vault and the key epoch", async () => {
    const owner = await generateAccountKeyPair();
    const member = await generateAccountKeyPair();
    const wrapped = await wrapFor(owner, member, generateVaultKeyBytes());

    await expect(unwrapFor(wrapped, member, owner, { vaultId: "other-vault" })).rejects.toThrow();
    await expect(unwrapFor(wrapped, member, owner, { epoch: EPOCH + 1 })).rejects.toThrow();
  });

  it("refuses every tampered region of the wrapped blob", async () => {
    const owner = await generateAccountKeyPair();
    const member = await generateAccountKeyPair();
    const wrapped = await wrapFor(owner, member, generateVaultKeyBytes());

    for (const index of [0, 5, 40, wrapped.length - 1]) {
      await expect(unwrapFor(flip(wrapped, index), member, owner)).rejects.toThrow();
    }
    await expect(unwrapFor(wrapped.slice(0, wrapped.length - 1), member, owner)).rejects.toThrow(/length/);
  });

  it("refuses an all-zero (low-order) public key", async () => {
    const owner = await generateAccountKeyPair();
    const member = await generateAccountKeyPair();
    const zero = new Uint8Array(32);

    // Wrapping to a zero recipient either refuses the import or throws in ECDH.
    for (const lowOrder of [zero, ORDER_8]) {
      await expect(
        wrapVaultKey({
          vaultKey: generateVaultKeyBytes(),
          sender: owner,
          recipientPublicKey: lowOrder,
          vaultId: VAULT,
          epoch: EPOCH,
        }),
      ).rejects.toThrow();
    }

    // A blob whose sender is zero and a caller that trusts zero is refused by ECDH.
    const wrapped = await wrapFor(owner, member, generateVaultKeyBytes());
    const withZeroSender = wrapped.slice();
    withZeroSender.fill(0, 1, 1 + 32);
    await expect(
      unwrapVaultKey({
        wrapped: withZeroSender,
        recipient: member,
        trustedSenderPublicKey: zero,
        vaultId: VAULT,
        epoch: EPOCH,
      }),
    ).rejects.toThrow();
  });

  it("exports and reimports the account private key", async () => {
    const owner = await generateAccountKeyPair();
    const member = await generateAccountKeyPair();
    const vaultKey = generateVaultKeyBytes();
    const wrapped = await wrapFor(owner, member, vaultKey);

    const pkcs8 = await exportAccountPrivateKey(member);
    const restored: AccountKeyPair = {
      publicKey: await importAccountPublicKey(await exportAccountPublicKey(member)),
      privateKey: await importAccountPrivateKey(pkcs8, true),
    };
    expect(Array.from(await unwrapFor(wrapped, restored, owner))).toEqual(Array.from(vaultKey));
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
