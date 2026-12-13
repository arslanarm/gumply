/**
 * #2cfkvgw7: two devices in one live room. A leaves first, and its round commits the room's text
 * of that moment. B still holds the page, so its round puts A's commit off, and the room goes on on
 * the same line. When B leaves, its file is the room's later text. A's commit is an earlier state of
 * that room: merged from it (by the whole text's hash, which B's room went through), the later text
 * wins with no conflict copy. Anything else stays a merge from the old base, or a copy.
 */
import { createHash } from "node:crypto";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { roomTextKey } from "@gumply/sync-engine/live/room-states";
import { createRuleHarness, text, type RuleHarness } from "./rules-harness.js";

const stamped = (time: string, two: string, tags = "[]") => `---\ntags: ${tags}\nupdated: ${time}\n---\n\nOne.\n\n${two}\n`;
const visible = async (root: string) => (await readdir(root)).filter((name) => !name.startsWith(".")).sort();
/** The hashes B's renderer hands over: each room text, as the editor serializes it. */
const statesOf = (...bodies: string[]) => new Set(bodies.map((body) => createHash("sha256").update(roomTextKey(`One.\n\n${body}`)).digest("hex")));

let h: RuleHarness;
let liveA: Set<string>;
let liveB: Set<string>;
let logB: string[];
beforeEach(async () => {
  h = await createRuleHarness();
  liveA = new Set();
  liveB = new Set();
  logB = [];
});
afterEach(async () => { await h.close(); });

/** A leaves with `early` (A's file, then committed); B stays, its room goes on to `later`, then B leaves. */
async function leaveOneAfterTheOther(input: { early: string; earlyOnA?: string; later: string; statesOnB?: Set<string> }) {
  const a = await h.device("A", { "Live.md": stamped("2026-12-13T10:00:00.000Z", "Two.") }, { excludePaths: () => liveA });
  const b = await h.device("B", {}, {
    excludePaths: () => liveB,
    ...(input.statesOnB ? { roomStates: (path: string) => (path === "Live.md" && liveB.size === 0 ? input.statesOnB : undefined) } : {}),
    log: (event) => logB.push(event),
  });
  await a.sync.run();
  await b.sync.run();
  liveA.add("Live.md");
  liveB.add("Live.md");
  await writeFile(join(a.root, "Live.md"), input.earlyOnA ?? input.early);
  await writeFile(join(b.root, "Live.md"), input.early);
  // A leaves: its round sends the room's text of that moment. B still holds the page and puts it off.
  liveA.clear();
  await a.sync.run();
  await b.sync.run();
  // The room goes on; B's file follows it. Then B leaves too.
  await writeFile(join(b.root, "Live.md"), input.later);
  liveB.clear();
  await b.sync.run();
  await a.sync.run();
  return { a, b };
}

it("the room's later text, from the device that stayed, makes no conflict copy of its earlier text", async () => {
  const later = stamped("2026-12-13T10:00:09.000Z", "Two. A-typed B-typed more");
  const { a, b } = await leaveOneAfterTheOther({
    early: stamped("2026-12-13T10:00:05.100Z", "Two. A-typed B-typed"),
    earlyOnA: stamped("2026-12-13T10:00:05.000Z", "Two. A-typed B-typed"),
    later,
    statesOnB: statesOf("Two. A-typed", "Two. A-typed B-typed", "Two. A-typed B-typed more"),
  });
  for (const device of [a, b]) {
    expect(await visible(device.root)).toEqual(["Live.md"]);
    expect(await text(join(device.root, "Live.md"))).toBe(later);
  }
  expect(logB).toContain("live_round_base_from_room:1");
}, 30000);

it("a put-off version the room never went through here still makes a copy", async () => {
  const later = stamped("2026-12-13T10:00:09.000Z", "Two. A-typed B-typed more");
  const early = stamped("2026-12-13T10:00:05.100Z", "Two. A-typed B-typed");
  const { b } = await leaveOneAfterTheOther({
    early,
    later,
    // Only the later text: B's room never showed A's version.
    statesOnB: statesOf("Two. A-typed B-typed more"),
  });
  // As before the change: B keeps its text and A's version in a conflict copy.
  const names = await visible(b.root);
  const copies = names.filter((name) => /Gumply sync conflict/.test(name));
  expect(names).toHaveLength(2);
  expect(copies).toHaveLength(1);
  expect(await text(join(b.root, "Live.md"))).toBe(later);
  expect(await text(join(b.root, copies[0]!))).toBe(early);
  expect(logB.some((event) => event.startsWith("live_round_base_from_room"))).toBe(false);
}, 30000);

it("what the room deleted after the put-off version stays deleted", async () => {
  // The room had "A-typed", then deleted it: the put-off version still has it.
  const later = stamped("2026-12-13T10:00:09.000Z", "Two. B-typed more");
  const { a, b } = await leaveOneAfterTheOther({
    early: stamped("2026-12-13T10:00:05.100Z", "Two. A-typed B-typed"),
    later,
    statesOnB: statesOf("Two. A-typed B-typed", "Two. B-typed", "Two. B-typed more"),
  });
  for (const device of [a, b]) {
    expect(await visible(device.root)).toEqual(["Live.md"]);
    expect(await text(join(device.root, "Live.md"))).toBe(later);
  }
}, 30000);

it("a property the leaving device changed is kept: properties still merge from the old base", async () => {
  // A added a tag (properties aren't in the room) and left; B's later text has its own `updated:`.
  const { a, b } = await leaveOneAfterTheOther({
    early: stamped("2026-12-13T10:00:05.100Z", "Two. A-typed B-typed"),
    earlyOnA: stamped("2026-12-13T10:00:05.000Z", "Two. A-typed B-typed", "[x]"),
    later: stamped("2026-12-13T10:00:09.000Z", "Two. A-typed B-typed more"),
    statesOnB: statesOf("Two. A-typed B-typed", "Two. A-typed B-typed more"),
  });
  const merged = stamped("2026-12-13T10:00:09.000Z", "Two. A-typed B-typed more", "[x]");
  for (const device of [a, b]) {
    expect(await visible(device.root)).toEqual(["Live.md"]);
    expect(await text(join(device.root, "Live.md"))).toBe(merged);
  }
}, 30000);

it("only a version put off while the page was held counts: a later return to an earlier text is a change", async () => {
  const later = stamped("2026-12-13T10:00:09.000Z", "Two. A-typed B-typed more");
  const { a, b } = await leaveOneAfterTheOther({
    early: stamped("2026-12-13T10:00:05.100Z", "Two. A-typed B-typed"),
    later,
    statesOnB: statesOf("Two. A-typed B-typed", "Two. A-typed B-typed more"),
  });
  expect(await visible(b.root)).toEqual(["Live.md"]);
  // Nobody is live now. A takes the line back to an earlier text of the room; B edits it too.
  const reverted = stamped("2026-12-13T10:01:00.000Z", "Two. A-typed B-typed");
  await writeFile(join(a.root, "Live.md"), reverted);
  await a.sync.run();
  const own = stamped("2026-12-13T10:01:05.000Z", "Two. A-typed B-typed more, by B");
  await writeFile(join(b.root, "Live.md"), own);
  await b.sync.run();
  // Both changes are kept: B's in the page, A's in a copy, as for any edit of one line on two devices.
  const names = await visible(b.root);
  const copies = names.filter((name) => /Gumply sync conflict/.test(name));
  expect(copies).toHaveLength(1);
  expect(await text(join(b.root, "Live.md"))).toBe(own);
  expect(await text(join(b.root, copies[0]!))).toBe(reverted);
}, 30000);
