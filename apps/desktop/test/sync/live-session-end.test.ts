import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import type { DeviceSocket } from "../../src/sync/device-socket.js";
import { startLiveSession, type LivePage } from "@gumply/sync-engine/live/live-sessions";
import { decodeLiveMessage, encodeLiveMessage, LIVE_END, LIVE_JOIN, LIVE_JOINED, LIVE_LEAVE } from "@gumply/sync-engine/live/live-wire";

class FakeSocket implements DeviceSocket {
  readonly events: string[] = [];
  readonly sent: Uint8Array[] = [];
  private binary = new Set<(data: Uint8Array) => void>();
  sendBinary(data: Uint8Array): boolean {
    this.sent.push(data);
    const message = decodeLiveMessage(data);
    if (message.type === LIVE_JOIN) {
      this.events.push("join");
      queueMicrotask(() => {
        const joined = encodeLiveMessage(LIVE_JOINED, {
          vault: "v",
          fileId: "f",
          sessionId: "s1",
          seed: false,
          baseIndex: 0,
          updates: [],
          snapshot: null,
        });
        for (const listener of this.binary) listener(joined);
      });
    } else if (message.type === LIVE_END) {
      this.events.push("end");
    } else if (message.type === LIVE_LEAVE) {
      this.events.push("leave");
    }
    return true;
  }
  onBinary(listener: (data: Uint8Array) => void): () => void {
    this.binary.add(listener);
    return () => this.binary.delete(listener);
  }
  onOpen(): () => void { return () => undefined; }
  onDown(): () => void { return () => undefined; }
  onStop(): () => void { return () => undefined; }
  onClose(): () => void { return () => undefined; }
  isOpen(): boolean { return true; }
  drop(): void {}
  stop(): void {}
}

class Page implements LivePage {
  encodeState(): Uint8Array { return new Uint8Array([1]); }
  resetTo(): void {}
  applyUpdate(): void {}
  onLocalUpdate(): () => void { return () => undefined; }
}

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "gumply-live-end-")); });

describe("LiveSessions start/end orchestration (L-W1-2/3 wiring)", () => {
  it("prepares (commits if ahead) before join, and ends by committing then sending live.end", async () => {
    const events: string[] = [];
    const socket = new FakeSocket();
    const session = startLiveSession({
      socket,
      identity: { account: "a", device: "d", deviceName: "A" },
      vaultId: "v",
      fileId: "f",
      page: new Page(),
      outbox: createLiveOutbox({ dir, vaultId: "v", fileId: "f", keyForEpoch: async () => null }),
      frameKey: async () => ({ epoch: 1, key: {} as CryptoKey }),
      prepare: async () => { events.push("prepare"); },
      flush: async () => { events.push("flush"); },
      commit: async () => { events.push("commit"); return { seq: 7 }; },
    });

    await session.start();
    expect(events).toEqual(["prepare"]);
    expect(socket.events).toContain("join");

    await session.finish();
    expect(events).toEqual(["prepare", "flush", "commit"]);
    const end = socket.sent.map((data) => decodeLiveMessage(data)).find((m) => m.type === LIVE_END);
    expect(end).toBeDefined();
    expect(end!.header).toMatchObject({ sessionId: "s1", seq: 7 });
    // The end path must not also send a leave.
    expect(socket.events).not.toContain("leave");
    await rm(dir, { recursive: true, force: true });
  });
});
