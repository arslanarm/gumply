import { describe, expect, it } from "vitest";
import {
  BIP39_ENGLISH_WORDS,
  RECOVERY_WORD_COUNT,
  deriveRecoveryAesKey,
  fromHex,
  generateAccountKeyPair,
  generateRecoveryEntropy,
  generateRecoveryKey,
  exportAccountPrivateKey,
  importAccountPrivateKey,
  recoveryAesKeyFromWords,
  recoveryEntropyToWords,
  recoveryWordsToEntropy,
  splitRecoveryWords,
  unwrapAccountPrivateKey,
  wrapAccountPrivateKey,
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
    const entropy = generateRecoveryEntropy();
    const aesKey = await deriveRecoveryAesKey(entropy);
    const pkcs8 = await privateKey();

    const wrapped = await wrapAccountPrivateKey(aesKey, pkcs8);
    const got = await unwrapAccountPrivateKey(aesKey, wrapped);
    expect(Array.from(got)).toEqual(Array.from(pkcs8));

    // The recovered bytes are a usable X25519 private key.
    await expect(importAccountPrivateKey(got)).resolves.toBeDefined();
  });

  it("reproduces the same AES key from the same 12 words", async () => {
    const { words } = await generateRecoveryKey();
    const a = await recoveryAesKeyFromWords(words);
    const b = await recoveryAesKeyFromWords(words.join(" ").toUpperCase());
    const pkcs8 = await privateKey();
    const wrapped = await wrapAccountPrivateKey(a, pkcs8);
    expect(Array.from(await unwrapAccountPrivateKey(b, wrapped))).toEqual(Array.from(pkcs8));
  });

  it("refuses the wrong recovery phrase and a tampered wrapping", async () => {
    const { aesKey, words } = await generateRecoveryKey();
    const pkcs8 = await privateKey();
    const wrapped = await wrapAccountPrivateKey(aesKey, pkcs8);

    const other = await generateRecoveryKey();
    expect(other.words.join(" ")).not.toBe(words.join(" "));
    await expect(unwrapAccountPrivateKey(other.aesKey, wrapped)).rejects.toThrow();

    const tampered = wrapped.slice();
    tampered[tampered.length - 1]! ^= 0x01;
    await expect(unwrapAccountPrivateKey(aesKey, tampered)).rejects.toThrow();
    await expect(unwrapAccountPrivateKey(aesKey, wrapped.slice(0, 10))).rejects.toThrow(/wrapped/);
  });

  it("generates a 12-word phrase usable for the whole flow", async () => {
    const { words, aesKey } = await generateRecoveryKey();
    expect(words).toHaveLength(RECOVERY_WORD_COUNT);
    const pkcs8 = await privateKey();
    const wrapped = await wrapAccountPrivateKey(aesKey, pkcs8);
    const recovered = await unwrapAccountPrivateKey(await recoveryAesKeyFromWords(words), wrapped);
    expect(Array.from(recovered)).toEqual(Array.from(pkcs8));
  });
});
