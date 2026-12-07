/**
 * Sync spike (park/sync-spike): opaque, end-to-end encrypted relay frames.
 *
 * The relay only ever sees ciphertext plus the key epoch. A frame is:
 *   [magic:1 = 1][epoch:4 big-endian][nonce:12][AES-256-GCM ciphertext+tag]
 * The AAD binds the vault, file and epoch, so the relay cannot swap frames
 * between files or epochs. A fresh random nonce per frame.
 */

const MAGIC = 1;
const HEADER = 1 + 4 + 12;

function aad(vaultId: string, fileId: string, epoch: number): Uint8Array {
  return new TextEncoder().encode(`gumply-sync\n${vaultId}\n${fileId}\n${epoch}`);
}

export async function generateVaultKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
}

/** Encrypt one opaque Yjs update. `epoch` is cleartext metadata the relay may not alter. */
export async function encryptUpdate(
  key: CryptoKey,
  epoch: number,
  vaultId: string,
  fileId: string,
  update: Uint8Array,
): Promise<Uint8Array> {
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > 0xffffffff) throw new Error("bad key epoch");
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad(vaultId, fileId, epoch) as BufferSource },
      key,
      update as BufferSource,
    ),
  );
  const frame = new Uint8Array(HEADER + cipher.length);
  const view = new DataView(frame.buffer);
  frame[0] = MAGIC;
  view.setUint32(1, epoch);
  frame.set(nonce, 5);
  frame.set(cipher, HEADER);
  return frame;
}

/** Read the key epoch without a key (the relay may route on it). */
export function frameEpoch(frame: Uint8Array): number {
  if (frame[0] !== MAGIC || frame.length < HEADER) throw new Error("bad frame");
  return new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(1);
}

/** Decrypt one frame, failing if the epoch or AAD differs from what the caller expects. */
export async function decryptUpdate(
  key: CryptoKey,
  epoch: number,
  vaultId: string,
  fileId: string,
  frame: Uint8Array,
): Promise<Uint8Array> {
  if (frame[0] !== MAGIC || frame.length < HEADER) throw new Error("bad frame");
  const got = frameEpoch(frame);
  if (got !== epoch) throw new Error(`key epoch mismatch: frame ${got}, expected ${epoch}`);
  const nonce = frame.slice(5, HEADER);
  const cipher = frame.slice(HEADER);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad(vaultId, fileId, epoch) as BufferSource },
      key,
      cipher as BufferSource,
    ),
  );
}
