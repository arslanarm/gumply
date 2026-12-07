/** The WebCrypto `SubtleCrypto` the package uses, with one clear failure. */

export function subtle(): SubtleCrypto {
  const value = globalThis.crypto?.subtle;
  if (!value) {
    throw new Error("WebCrypto is not available in this environment");
  }
  return value;
}

export function randomBytes(length: number): Uint8Array {
  const value = globalThis.crypto;
  if (!value?.getRandomValues) {
    throw new Error("WebCrypto is not available in this environment");
  }
  return value.getRandomValues(new Uint8Array(length));
}
