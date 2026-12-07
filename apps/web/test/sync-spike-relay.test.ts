/**
 * Sync spike step 5: the relay sees no plaintext, and every frame carries a key epoch.
 */
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { decryptUpdate, encryptUpdate, frameEpoch, generateVaultKey } from "../src/sync-spike/crypto.js";
import { connect, send, startRelay, waitFor, type Relay } from "./support/sync-relay.js";

const VAULT = "vault-test";
const FILE = "page-test";
const EPOCH = 7;
const PAGE_TEXT = "Secret page text the relay must never see.";

let relay: Relay | undefined;
afterEach(async () => {
  await relay?.close();
  relay = undefined;
});

function containsText(frame: Uint8Array, text: string): boolean {
  const needle = new TextEncoder().encode(text);
  outer: for (let i = 0; i + needle.length <= frame.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) if (frame[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

describe("sync spike step 5: encrypted relay", () => {
  it("forwards ciphertext only; the epoch is visible and the plaintext is not", async () => {
    relay = await startRelay();
    const key = await generateVaultKey();

    const doc = new Y.Doc();
    doc.getText("page").insert(0, PAGE_TEXT);
    const update = Y.encodeStateAsUpdate(doc);

    const frame = await encryptUpdate(key, EPOCH, VAULT, FILE, update);
    expect(frameEpoch(frame)).toBe(EPOCH);

    const a = await connect(relay.port);
    const b = await connect(relay.port);
    await send(a.socket, frame);
    await waitFor(b.received, 1);

    // The second device recovers exactly the update, with the same epoch.
    const got = b.received[0]!;
    expect(frameEpoch(got)).toBe(EPOCH);
    const plain = await decryptUpdate(key, EPOCH, VAULT, FILE, got);
    expect(Array.from(plain)).toEqual(Array.from(update));

    // The relay captured the frame but no page text is anywhere in it.
    expect(relay.captured).toHaveLength(1);
    for (const captured of relay.captured) expect(containsText(captured, PAGE_TEXT)).toBe(false);

    // AAD binds the file: another file cannot decrypt the frame.
    await expect(decryptUpdate(key, EPOCH, VAULT, "other-page", got)).rejects.toThrow();

    // A wrong epoch is refused, so a relay can't silently replay across epochs.
    await expect(decryptUpdate(key, EPOCH + 1, VAULT, FILE, got)).rejects.toThrow();

    a.socket.close();
    b.socket.close();
  });
});
