import { describe, expect, it } from "vitest";
import {
  BIP39_ENGLISH_WORDS,
  RECOVERY_WORD_COUNT,
  deriveRecoveryAesKey,
  exportAccountPrivateKey,
  exportAccountPublicKey,
  fromHex,
  generateAccountKeyPair,
  generateRecoveryEntropy,
  generateRecoveryKey,
  importAccountPrivateKey,
  recoveryAesKeyFromWords,
  recoveryEntropyToWords,
  recoveryWordsToEntropy,
  splitRecoveryWords,
  unwrapAccountPrivateKey,
  unwrapPrivateKey,
  wrapAccountPrivateKey,
  wrapPrivateKey,
  type AccountBinding,
  type AccountKeyPair,
} from "../src/index.js";

// The published BIP39 English test vectors for 128-bit entropy.
const VECTORS: Array<[string, string]> = [
  [
    "00000000000000000000000000000000",
    "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
  ],
  [
    "7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f",
    "legal winner thank year wave sausage worth useful legal winner thank yellow",
  ],
  [
    "80808080808080808080808080808080",
    "letter advice cage absurd amount doctor acoustic avoid letter advice cage above",
  ],
  [
    "ffffffffffffffffffffffffffffffff",
    "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong",
  ],
];

async function accountOf(pair: AccountKeyPair, accountId = "acct-1"): Promise<AccountBinding> {
  return { accountId, accountPublicKey: await exportAccountPublicKey(pair) };
}

describe("BIP39 recovery key", () => {
  it("has the full 2048-word English list with no duplicates", () => {
    expect(BIP39_ENGLISH_WORDS).toHaveLength(2048);
    expect(new Set(BIP39_ENGLISH_WORDS).size).toBe(2048);
    expect(BIP39_ENGLISH_WORDS[0]).toBe("abandon");
    expect(BIP39_ENGLISH_WORDS[2047]).toBe("zoo");
  });

  it("matches the published BIP39 vectors", async () => {
    for (const [hex, phrase] of VECTORS) {
      const entropy = fromHex(hex);
      expect((await recoveryEntropyToWords(entropy)).join(" ")).toBe(phrase);
      const decoded = await recoveryWordsToEntropy(phrase);
      expect(Array.from(decoded)).toEqual(Array.from(entropy));
    }
  });

  it("round-trips fresh 128-bit entropy through 12 words", async () => {
    for (let i = 0; i < 20; i += 1) {
      const entropy = generateRecoveryEntropy();
      const words = await recoveryEntropyToWords(entropy);
      expect(words).toHaveLength(RECOVERY_WORD_COUNT);
      expect(Array.from(await recoveryWordsToEntropy(words))).toEqual(Array.from(entropy));
    }
  });

  it("normalises case and whitespace when reading back", async () => {
    const entropy = fromHex("00000000000000000000000000000000");
    const decoded = await recoveryWordsToEntropy(
      "  ABANDON abandon   abandon\tAbandon abandon abandon abandon abandon abandon abandon abandon About ",
    );
    expect(Array.from(decoded)).toEqual(Array.from(entropy));
    expect(splitRecoveryWords("  ABANDON\nAbandon  ")).toEqual(["abandon", "abandon"]);
  });

  it("refuses a wrong word count, an unknown word and a bad checksum", async () => {
    await expect(recoveryWordsToEntropy("abandon abandon")).rejects.toThrow(/12 words/);
    await expect(
      recoveryWordsToEntropy("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon nope"),
    ).rejects.toThrow(/unknown/);
    // Replace the checksum word "about" with another valid word.
    await expect(
      recoveryWordsToEntropy("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon"),
    ).rejects.toThrow(/checksum/);
  });
});

describe("recovery wrapping of the account private key", () => {
  async function privateKey(): Promise<Uint8Array> {
    return exportAccountPrivateKey(await generateAccountKeyPair());
  }

  it("wraps and unwraps the account private key", async () => {
    const pair = await generateAccountKeyPair();
    const account = await accountOf(pair);
    const entropy = generateRecoveryEntropy();
    const aesKey = await deriveRecoveryAesKey(entropy, account);
    const pkcs8 = await exportAccountPrivateKey(pair);

    const wrapped = await wrapAccountPrivateKey(aesKey, pkcs8, account);
    const got = await unwrapAccountPrivateKey(aesKey, wrapped, account);
    expect(Array.from(got)).toEqual(Array.from(pkcs8));

    // The recovered bytes are a usable X25519 private key.
    await expect(importAccountPrivateKey(got)).resolves.toBeDefined();
  });

  it("reproduces the same AES key from the same 12 words", async () => {
    const pair = await generateAccountKeyPair();
    const account = await accountOf(pair);
    const { words } = await generateRecoveryKey(account);
    const a = await recoveryAesKeyFromWords(words, account);
    const b = await recoveryAesKeyFromWords(words.join(" ").toUpperCase(), account);
    const pkcs8 = await exportAccountPrivateKey(pair);
    const wrapped = await wrapAccountPrivateKey(a, pkcs8, account);
    expect(Array.from(await unwrapAccountPrivateKey(b, wrapped, account))).toEqual(Array.from(pkcs8));
  });

  it("refuses a wrapping moved to another account", async () => {
    const owner = await generateAccountKeyPair();
    const other = await generateAccountKeyPair();
    const ownerAccount = await accountOf(owner, "acct-owner");
    const otherAccount = await accountOf(other, "acct-other");
    const { words } = await generateRecoveryKey(ownerAccount);
    const ownerKey = await recoveryAesKeyFromWords(words, ownerAccount);
    const wrapped = await wrapAccountPrivateKey(ownerKey, await exportAccountPrivateKey(owner), ownerAccount);

    // Different account id and public key: the HKDF info and AAD both differ.
    const otherKey = await recoveryAesKeyFromWords(words, otherAccount);
    await expect(unwrapAccountPrivateKey(otherKey, wrapped, otherAccount)).rejects.toThrow();
    // Even the same public key under another id is refused.
    const renamedKey = await recoveryAesKeyFromWords(words, { ...ownerAccount, accountId: "renamed" });
    await expect(unwrapAccountPrivateKey(renamedKey, wrapped, { ...ownerAccount, accountId: "renamed" })).rejects.toThrow();
  });

  it("refuses a wrapping whose private key is not the account's", async () => {
    const accountPair = await generateAccountKeyPair();
    const account = await accountOf(accountPair);
    const stranger = await generateAccountKeyPair();
    const aesKey = await deriveRecoveryAesKey(generateRecoveryEntropy(), account);

    const wrapped = await wrapAccountPrivateKey(aesKey, await exportAccountPrivateKey(stranger), account);
    await expect(unwrapAccountPrivateKey(aesKey, wrapped, account)).rejects.toThrow(/does not match the account/);
  });

  it("keeps recovery and device wrappings apart", async () => {
    const pair = await generateAccountKeyPair();
    const account = await accountOf(pair);
    const aesKey = await deriveRecoveryAesKey(generateRecoveryEntropy(), account);
    const pkcs8 = await exportAccountPrivateKey(pair);

    const recovery = await wrapPrivateKey({
      wrappingKey: aesKey,
      privateKeyPkcs8: pkcs8,
      purpose: { kind: "recovery" },
      account,
    });
    const device = await wrapPrivateKey({
      wrappingKey: aesKey,
      privateKeyPkcs8: pkcs8,
      purpose: { kind: "device", deviceId: "device-1" },
      account,
    });

    await expect(
      unwrapPrivateKey({ wrappingKey: aesKey, wrapped: recovery, purpose: { kind: "device", deviceId: "device-1" }, account }),
    ).rejects.toThrow();
    await expect(
      unwrapPrivateKey({ wrappingKey: aesKey, wrapped: device, purpose: { kind: "recovery" }, account }),
    ).rejects.toThrow();
    // The same purpose still unwraps.
    expect(
      Array.from(await unwrapPrivateKey({ wrappingKey: aesKey, wrapped: device, purpose: { kind: "device", deviceId: "device-1" }, account })),
    ).toEqual(Array.from(pkcs8));
  });

  it("refuses the wrong recovery phrase and a tampered wrapping", async () => {
    const pair = await generateAccountKeyPair();
    const account = await accountOf(pair);
    const { aesKey, words } = await generateRecoveryKey(account);
    const pkcs8 = await exportAccountPrivateKey(pair);
    const wrapped = await wrapAccountPrivateKey(aesKey, pkcs8, account);

    const other = await generateRecoveryKey(account);
    expect(other.words.join(" ")).not.toBe(words.join(" "));
    await expect(unwrapAccountPrivateKey(other.aesKey, wrapped, account)).rejects.toThrow();

    const tampered = wrapped.slice();
    tampered[tampered.length - 1]! ^= 0x01;
    await expect(unwrapAccountPrivateKey(aesKey, tampered, account)).rejects.toThrow();
    await expect(unwrapAccountPrivateKey(aesKey, wrapped.slice(0, 10), account)).rejects.toThrow(/wrapped/);
  });

  it("generates a 12-word phrase usable for the whole flow", async () => {
    const pair = await generateAccountKeyPair();
    const account = await accountOf(pair);
    const { words, aesKey } = await generateRecoveryKey(account);
    expect(words).toHaveLength(RECOVERY_WORD_COUNT);
    const pkcs8 = await exportAccountPrivateKey(pair);
    const wrapped = await wrapAccountPrivateKey(aesKey, pkcs8, account);
    const recovered = await unwrapAccountPrivateKey(await recoveryAesKeyFromWords(words, account), wrapped, account);
    expect(Array.from(recovered)).toEqual(Array.from(pkcs8));
  });

  it("imports private keys non-extractable by default", async () => {
    const pkcs8 = await privateKey();
    const locked = await importAccountPrivateKey(pkcs8);
    const { subtle } = globalThis.crypto;
    await expect(subtle.exportKey("pkcs8", locked)).rejects.toThrow();
    const open = await importAccountPrivateKey(pkcs8, true);
    await expect(subtle.exportKey("pkcs8", open)).resolves.toBeDefined();
  });
});
