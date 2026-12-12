import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  deriveFrameKey,
  encodeLivePayload,
  encryptLiveFrame,
  generateVaultKeyBytes,
  LIVE_KIND_Y_UPDATE,
} from "@gumply/sync-crypto";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { inOutboxTurn } from "@gumply/sync-engine/live/live-sessions";

// The next `atomicWrite` holds after the outbox has read the file and before it writes it: the
// window in which another writer's change is overwritten by a stale copy.
const slow = vi.hoisted(() => ({ next: false, release: null as null | (() => void) }));
vi.mock("@gumply/sync-engine/fs-retry", async (importOriginal) => {
  const real = await importOriginal<typeof import("@gumply/sync-engine/fs-retry")>();
  return {
    ...real,
    atomicWrite: async (...args: Parameters<typeof real.atomicWrite>) => {
      if (slow.next) {
        slow.next = false;
        await new Promise<void>((resolve) => { slow.release = resolve; });
      }
      return real.atomicWrite(...args);
    },
  };
});

let dir: string;
let frameKey: CryptoKey;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-outbox-queue-"));
  frameKey = await deriveFrameKey(generateVaultKeyBytes(), "vault-1");
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const frame = (counter: number) =>
  encryptLiveFrame({
    frameKey,
    epoch: 1,
    sender: { account: "acct", device: "dev-a" },
    counter,
    vaultId: "vault-1",
    fileId: "page",
    sessionId: "sess-1",
    kind: LIVE_KIND_Y_UPDATE,
    payload: encodeLivePayload("A", new Uint8Array([counter])),
  });

/** A save held inside its write, then the session's removal; returns what the file holds after both. */
async function saveThenRemove(name: string, queued: boolean): Promise<number> {
  const outbox = createLiveOutbox({ dir, vaultId: "vault-1", fileId: "page", keyForEpoch: async () => frameKey, path: join(dir, `${name}.outbox`) });
  await outbox.append(await frame(0), "sess-1");
  const second = await frame(1);
  const run = <T>(write: () => Promise<T>) => (queued ? inOutboxTurn(outbox.path(), write) : write());
  slow.next = true;
  const save = run(() => outbox.appendAll([{ frame: second, sessionId: "sess-1" }]));
  // The save has read the file and is held in its write.
  await vi.waitFor(() => expect(slow.release).not.toBeNull());
  const removal = run(() => outbox.removeSession("sess-1"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  slow.release!();
  slow.release = null;
  await Promise.all([save, removal]);
  return outbox.size();
}

describe("#ew4nn2je: one page's outbox writes", () => {
  it("without the queue, a slow write lands last and brings back what the removal took (the hazard)", async () => {
    expect(await saveThenRemove("unqueued", false)).toBe(2);
  });

  it("through the queue, the removal waits for the slow write, and the last write wins", async () => {
    expect(await saveThenRemove("queued", true)).toBe(0);
  });
});
