/**
 * #2cfkvgw7: two devices in one live room. A leaves first, and its round commits the room's text
 * of that moment, stamped with the room and A's doc state vector. B still holds the page, so its
 * round puts A's commit off, and the room goes on on the same line. When B leaves, its doc had all
 * of A's state: A's version is an earlier state of B's room, so it is the merge base, and the later
 * text wins with no conflict copy. Anything else stays a merge from the old base, or a copy.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { decryptCommit, deriveFrameKey, encryptCommit, generateVaultKeyBytes } from "@gumply/sync-crypto";
import { createLiveBridge } from "@gumply/sync-engine/live/live-bridge";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { decodeLiveMessage, encodeLiveMessage, LIVE_ENDED, LIVE_JOIN, LIVE_JOINED } from "@gumply/sync-engine/live/live-wire";
import type { DeviceSocket } from "@gumply/sync-engine/live/device-socket";
import { LeftRooms, pageTextKey, type LeftRoom } from "@gumply/sync-engine/live/live-stamp";
import type { Remote } from "@gumply/sync-engine/remote";
import { createRuleHarness, text, vaultKey, type RuleHarness } from "./rules-harness.js";

const stamped = (time: string, two: string, tags = "[]", one = "One.") => `---\ntags: ${tags}\nupdated: ${time}\n---\n\n${one}\n\n${two}\n`;
const visible = async (root: string) => (await readdir(root)).filter((name) => !name.startsWith(".")).sort();
const copiesIn = async (root: string) => (await visible(root)).filter((name) => /Gumply sync conflict/.test(name));
/** What the editor reports as the text's hash: the page text without its properties. */
const textHash = (file: string) => createHash("sha256").update(pageTextKey(file)).digest("hex");
/** Every page file of a device, as text. */
const allText = async (root: string) => (await Promise.all((await visible(root)).map((name) => readFile(join(root, name), "utf8")))).join("\n");

const ROOM = "room-1";
// The room's doc as each device's editor had it: A left at `early`, B went on to `later`.
const roomDoc = new Y.Doc();
roomDoc.getText("t").insert(0, "A-typed B-typed");
const svEarly = Y.encodeStateVector(roomDoc);
roomDoc.getText("t").insert(roomDoc.getText("t").length, " more");
const svLater = Y.encodeStateVector(roomDoc);
// Another doc (other clients): it never had A's state.
const otherDoc = new Y.Doc();
otherDoc.getText("t").insert(0, "x");
const svOther = Y.encodeStateVector(otherDoc);

const EARLY = stamped("2026-12-13T10:00:05.100Z", "Two. A-typed B-typed");
const LATER = stamped("2026-12-13T10:00:09.000Z", "Two. A-typed B-typed more");

let h: RuleHarness;
let liveA: Set<string>;
let liveB: Set<string>;
let roomsA: LeftRooms;
let roomsB: LeftRooms;
let logA: string[];
let logB: string[];
beforeEach(async () => {
  h = await createRuleHarness();
  liveA = new Set();
  liveB = new Set();
  roomsA = new LeftRooms();
  roomsB = new LeftRooms();
  logA = [];
  logB = [];
});
afterEach(async () => { await h.close(); });

interface Scenario {
  /** The room's text when A left: A's file, and B's. */
  early?: string;
  /** A's file when its round commits (default: `early`, as the room wrote it). */
  aCommits?: string;
  /** What A's editor reported leaving (default: its doc at `early`). */
  aLeft?: LeftRoom;
  /** The room's text when B left. */
  later?: string;
  /** B's file when its round runs (default: `later`, as the room wrote it). */
  bFile?: string;
  /** What B's editor reported leaving (default: its doc at `later`). */
  bLeft?: LeftRoom;
  /** #78f6j9t9: how B's record gets to B's rooms (default: set as a close of the page gives it). */
  bLeaves?: (rooms: LeftRooms, report: { sv: Uint8Array; hash: string }) => Promise<void>;
  earlyTags?: string;
  /** Rewrites A's commit on its way to the server. */
  rewriteA?: (commit: { changes: Array<Record<string, unknown>> }) => void;
}

/** A's remote, with each commit it posts rewritten (decrypted, changed, encrypted again). */
const rewriting = (rewrite: NonNullable<Scenario["rewriteA"]>) => (base: Remote): Remote => ({
  ...base,
  postCommit: async (vaultId, input) => {
    const plain = await decryptCommit({ vaultKey, epoch: input.epoch, vaultId, seq: input.seq, frame: input.frame, plaintext: new Uint8Array() });
    const commit = JSON.parse(new TextDecoder().decode(plain)) as { changes: Array<Record<string, unknown>> };
    // Only the stamped commit, the last A sends: a frame sent again otherwise breaks the chain.
    if (!commit.changes.some((change) => change.live)) return base.postCommit(vaultId, input);
    rewrite(commit);
    const frame = await encryptCommit({ vaultKey, epoch: input.epoch, vaultId, seq: input.seq, plaintext: new TextEncoder().encode(JSON.stringify(commit)) });
    return base.postCommit(vaultId, { ...input, frame });
  },
});

/** A leaves with the room's early text; B stays, its room goes on to the later text, then B leaves. */
async function leaveOneAfterTheOther(input: Scenario = {}) {
  const early = input.early ?? EARLY;
  const later = input.later ?? LATER;
  const a = await h.device("A", { "Live.md": stamped("2026-12-13T10:00:00.000Z", "Two.") }, {
    excludePaths: () => liveA,
    liveRooms: roomsA,
    log: (event) => logA.push(event),
    ...(input.rewriteA ? { wrapRemote: rewriting(input.rewriteA) } : {}),
  });
  const b = await h.device("B", {}, { excludePaths: () => liveB, liveRooms: roomsB, log: (event) => logB.push(event) });
  await a.sync.run();
  await b.sync.run();
  liveA.add("Live.md");
  liveB.add("Live.md");
  await writeFile(join(a.root, "Live.md"), input.earlyTags ? early.replace("tags: []", `tags: ${input.earlyTags}`) : early);
  await writeFile(join(b.root, "Live.md"), early.replace("10:00:05.100Z", "10:00:05.200Z"));
  // A leaves: its editor reports its doc; its round commits the file. B still holds the page.
  roomsA.set("Live.md", input.aLeft ?? { room: ROOM, sv: svEarly, hash: textHash(early) });
  if (input.aCommits) await writeFile(join(a.root, "Live.md"), input.aCommits);
  liveA.clear();
  await a.sync.run();
  await b.sync.run();
  // The room goes on; B's file follows it. Then B leaves too.
  await writeFile(join(b.root, "Live.md"), later);
  if (input.bLeaves) await input.bLeaves(roomsB, { sv: svLater, hash: textHash(later) });
  else roomsB.set("Live.md", input.bLeft ?? { room: ROOM, sv: svLater, hash: textHash(later) });
  if (input.bFile) await writeFile(join(b.root, "Live.md"), input.bFile);
  liveB.clear();
  await b.sync.run();
  if (!input.rewriteA) await a.sync.run();
  return { a, b };
}

describe("a version committed from the room this device left is its merge base", () => {
  it("the room's later text, from the device that stayed, makes no conflict copy of its earlier text", async () => {
    const { a, b } = await leaveOneAfterTheOther();
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Live.md"]);
      expect(await text(join(device.root, "Live.md"))).toBe(LATER);
    }
    expect(logA).toContain("live_stamped:1");
    expect(logB).toContain("live_round_base_from_room:1");
  }, 30000);

  it("what the room deleted after the stamped version stays deleted", async () => {
    // The room had "A-typed", then deleted it: the stamped version still has it.
    const later = stamped("2026-12-13T10:00:09.000Z", "Two. B-typed more");
    const { a, b } = await leaveOneAfterTheOther({ later });
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Live.md"]);
      expect(await text(join(device.root, "Live.md"))).toBe(later);
    }
  }, 30000);

  it("a property the leaving device changed is kept: properties still merge from the old base", async () => {
    // A added a tag (properties aren't in the room) and left; B's later text has its own `updated:`.
    const { a, b } = await leaveOneAfterTheOther({ earlyTags: "[x]" });
    const merged = stamped("2026-12-13T10:00:09.000Z", "Two. A-typed B-typed more", "[x]");
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Live.md"]);
      expect(await text(join(device.root, "Live.md"))).toBe(merged);
    }
  }, 30000);
});

describe("anything else merges from the old base, or makes a copy", () => {
  /** B keeps its text, and A's version is in one conflict copy. */
  async function copiedOnB(b: { root: string }, early: string) {
    const copies = await copiesIn(b.root);
    expect(copies).toHaveLength(1);
    expect(await text(join(b.root, "Live.md"))).toBe(LATER);
    expect(await text(join(b.root, copies[0]!))).toBe(early);
    expect(logB.some((event) => event.startsWith("live_round_base_from_room"))).toBe(false);
  }

  it("B's doc never had A's state: a copy", async () => {
    const { b } = await leaveOneAfterTheOther({ bLeft: { room: ROOM, sv: svOther, hash: textHash(LATER) } });
    await copiedOnB(b, EARLY);
  }, 30000);

  it("A's version is from another room: a copy", async () => {
    const { b } = await leaveOneAfterTheOther({ bLeft: { room: "room-2", sv: svLater, hash: textHash(LATER) } });
    await copiedOnB(b, EARLY);
  }, 30000);

  // Each of these leaves A's file other than the text its room wrote, when its round commits it: the
  // commit goes out unstamped, so B merges it from the old base and A's change is kept.
  const time = "2026-12-13T10:00:07.000Z";
  it.each([
    ["an offline edit after leaving", stamped(time, "Two. A-typed B-typed, typed offline"), "typed offline"],
    ["another app's write", `${stamped(time, "Two. A-typed B-typed")}\nFrom another app.\n`, "From another app."],
    ["a History restore", stamped(time, "Two. restored from History"), "restored from History"],
    ["an outside edit the room didn't take, its doc state included", stamped(time, "Two. A-typed B-typed", "[]", "One. Edited outside."), "Edited outside."],
  ])("A's file changed by %s goes out unstamped, and nothing of it is lost on B", async (_name, aCommits, marker) => {
    const { b } = await leaveOneAfterTheOther({ aCommits });
    expect(logA.some((event) => event.startsWith("live_stamped"))).toBe(false);
    expect(await allText(b.root)).toContain(marker);
    expect(await copiesIn(b.root)).toHaveLength(1);
  }, 30000);

  // The old base on purpose, not the stamped version: with that as base B's restore would silently win over
  // the room's text; the old base gives a merge or a copy (§1.1, @lead on #2cfkvgw7).
  it("B's own file isn't its room's text (a History restore): A's version merges from the old base", async () => {
    const bFile = stamped("2026-12-13T10:00:09.000Z", "Two. restored from History");
    const { b } = await leaveOneAfterTheOther({ bFile });
    expect(logB.some((event) => event.startsWith("live_round_base_from_room"))).toBe(false);
    expect(await allText(b.root)).toContain("Two. A-typed B-typed");
    expect(await allText(b.root)).toContain("Two. restored from History");
  }, 30000);

  it("a stamp whose text isn't the version's: a copy", async () => {
    const { b } = await leaveOneAfterTheOther({
      rewriteA: (commit) => {
        for (const change of commit.changes) if (change.live) (change.live as { text: string }).text = "0".repeat(64);
      },
    });
    await copiedOnB(b, EARLY);
  }, 30000);

  it.each([
    ["unknown_version", { v: 2, room: ROOM }],
    ["malformed", { v: 1, room: 5 }],
  ])("a stamp this version can't read (%s) is logged, and makes a copy", async (reason, live) => {
    const { b } = await leaveOneAfterTheOther({
      rewriteA: (commit) => {
        for (const change of commit.changes) if (change.live) change.live = live;
      },
    });
    await copiedOnB(b, EARLY);
    expect(logB).toContain(`live_stamp_ignored:${reason}:1`);
  }, 30000);

  it("a later return to an earlier text of the room, unstamped, is a change", async () => {
    const { a, b } = await leaveOneAfterTheOther();
    expect(await visible(b.root)).toEqual(["Live.md"]);
    // Nobody is live now. A takes the line back to an earlier text of the room; B edits it too.
    const reverted = stamped("2026-12-13T10:01:00.000Z", "Two. A-typed B-typed");
    await writeFile(join(a.root, "Live.md"), reverted);
    await a.sync.run();
    const own = stamped("2026-12-13T10:01:05.000Z", "Two. A-typed B-typed more, by B");
    await writeFile(join(b.root, "Live.md"), own);
    await b.sync.run();
    // Both changes are kept: B's in the page, A's in a copy, as for any edit of one line on two devices.
    const copies = await copiesIn(b.root);
    expect(copies).toHaveLength(1);
    expect(await text(join(b.root, "Live.md"))).toBe(own);
    expect(await text(join(b.root, copies[0]!))).toBe(reverted);
  }, 30000);

  it("a left room stamps one commit of the page at most", async () => {
    const { a } = await leaveOneAfterTheOther();
    expect(roomsA.get("Live.md")).toBeUndefined();
    // The same text written again later (by anyone) is not the room's any more: unstamped.
    await writeFile(join(a.root, "Live.md"), stamped("2026-12-13T10:02:00.000Z", "Two. A-typed B-typed more, again"));
    logA.length = 0;
    await a.sync.run();
    expect(logA.some((event) => event.startsWith("live_stamped"))).toBe(false);
  }, 30000);
});

/**
 * #78f6j9t9: the room `room` ends under B's open page (A made the last edit and left): main's bridge
 * releases the page itself, and B's window, hearing `ended` a moment later (over IPC), reports its
 * room doc. Resolves once the page is released, when B's round would start.
 */
function roomEndsUnderOpenPage(room: string) {
  return async (rooms: LeftRooms, report: { sv: Uint8Array; hash: string }): Promise<void> => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-room-ended-"));
    try {
      const key = await deriveFrameKey(generateVaultKeyBytes(), "v");
      const listeners = new Set<(data: Uint8Array) => void>();
      const socket: DeviceSocket = {
        sendBinary: (data) => {
          const message = decodeLiveMessage(data);
          if (message.type !== LIVE_JOIN) return true;
          const { id } = message.header as { id?: string };
          const joined = encodeLiveMessage(LIVE_JOINED, { vault: "v", fileId: "f", sessionId: room, seed: true, baseIndex: 0, updates: [], snapshot: null, id });
          queueMicrotask(() => { for (const listener of listeners) listener(joined); });
          return true;
        },
        onBinary: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        onOpen: () => () => undefined,
        onDown: () => () => undefined,
        onStop: () => () => undefined,
        onClose: () => () => undefined,
        isOpen: () => true,
        drop: () => undefined,
        stop: () => undefined,
      };
      let released!: () => void;
      const done = new Promise<void>((resolve) => { released = resolve; });
      const bridge = createLiveBridge({
        socket,
        identity: { account: "b", device: "db", deviceName: "B" },
        vaultId: "v",
        frameKey: async () => ({ epoch: 1, key }),
        outboxFor: (fileId) => createLiveOutbox({ dir, vaultId: "v", fileId, keyForEpoch: async () => key }),
        emit: (event) => {
          if (event.event !== "ended") return;
          const left = { v: 1, sv: Buffer.from(report.sv).toString("base64"), hash: report.hash };
          setTimeout(() => bridge.close("Live.md", left), 20);
        },
        flush: async () => undefined,
        onLeftRoom: (path, left) => rooms.set(path, left),
        onPageClose: () => released(),
      });
      await bridge.open({ path: "Live.md", fileId: "f", readOnly: false });
      for (const listener of listeners) listener(encodeLiveMessage(LIVE_ENDED, { vault: "v", fileId: "f", sessionId: room, seq: 9 }));
      await done;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

describe("#78f6j9t9: the room ends under the open page of the device that stayed", () => {
  it("its release still has its room's record: A's earlier version is the base, with no copy", async () => {
    const { a, b } = await leaveOneAfterTheOther({ bLeaves: roomEndsUnderOpenPage(ROOM) });
    for (const device of [a, b]) {
      expect(await visible(device.root)).toEqual(["Live.md"]);
      expect(await text(join(device.root, "Live.md"))).toBe(LATER);
    }
    expect(logB).toContain("live_round_base_from_room:1");
  }, 30000);

  it("a version that isn't from that room still makes a copy", async () => {
    const { b } = await leaveOneAfterTheOther({ bLeaves: roomEndsUnderOpenPage("room-2") });
    const copies = await copiesIn(b.root);
    expect(copies).toHaveLength(1);
    expect(await text(join(b.root, "Live.md"))).toBe(LATER);
    expect(await text(join(b.root, copies[0]!))).toBe(EARLY);
    expect(logB.some((event) => event.startsWith("live_round_base_from_room"))).toBe(false);
  }, 30000);
});
