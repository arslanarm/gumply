/**
 * Sync spike steps 2–4, on the real editor pipeline and real files:
 * session start (§3.2.1), session end (§3.2.3), outside edit mid-session (§3.2.4).
 */
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { applyDiff, Device, sync } from "./support/sync-session.js";
import { setupDom } from "./support/editor.js";

beforeAll(() => setupDom());

const BASE = "Block one.\n\nBlock two.\n\nBlock three.";
const B_EDIT = "Block one.\n\nBlock two, edited by B.\n\nBlock three.";

let scratch: string | undefined;
afterEach(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
  scratch = undefined;
});

async function devices(): Promise<{ root: string; a: Device; b: Device }> {
  const root = join(process.env.SWARM_DATA ?? join(homedir(), ".swarm", "swarm-data"), "sync-spike-tests");
  await mkdir(root, { recursive: true });
  scratch = await mkdtemp(join(root, "run-"));
  const a = new Device(scratch, "device-a");
  const b = new Device(scratch, "device-b");
  await a.setup(BASE);
  await b.setup(BASE);
  a.startSession();
  b.adoptSession(a);
  return { root: scratch, a, b };
}

describe("sync spike step 2: session start (§3.2.1)", () => {
  it("a second device whose file differs goes to History and its diff applies as an edit", async () => {
    const { a, b } = await devices();
    await b.write(B_EDIT);
    const joined = await b.join(BASE);
    expect(joined.joinedClean).toBe(true);
    expect(joined.conflict).toBeUndefined();
    expect((await b.historyVersions()).length).toBe(1);
    expect(await b.historyVersions()).toHaveLength(1);

    sync(a, b);
    expect(a.serialize()).toBe(b.serialize());
    expect(a.serialize()).toContain("Block two, edited by B.");
    expect(a.serialize()).toContain("Block one.\n\n");
    expect(a.serialize()).toContain("Block three.");
  });

  it("an unmappable change becomes a conflict copy and the device joins clean", async () => {
    const { a, b } = await devices();
    const extra = `${BASE}\n\nBlock four.`;
    await b.write(extra);
    const joined = await b.join(BASE);
    expect(joined.joinedClean).toBe(false);
    expect(joined.conflict).toBeDefined();
    expect(await readFile(joined.conflict!, "utf8")).toBe(extra);
    // The session document is still the base: nothing was guessed in.
    expect(b.serialize()).toBe(BASE);
    sync(a, b);
    expect(a.serialize()).toBe(BASE);
    expect(await b.historyVersions()).toHaveLength(1);
  });
});

describe("sync spike step 3: session end (§3.2.3)", () => {
  it("after idle both files are equal and the .ydoc files are deleted", async () => {
    const { a, b } = await devices();
    applyDiff(b.ydocument, BASE, B_EDIT);
    sync(a, b);
    // A edits block three after B's edit is in the session.
    applyDiff(a.ydocument, B_EDIT, "Block one.\n\nBlock two, edited by B.\n\nBlock three, edited by A.");
    sync(a, b);

    const bytesA = await a.save();
    const bytesB = await b.save();
    expect(bytesA).toBe(bytesB);
    expect(bytesA).toContain("Block two, edited by B.");
    expect(bytesA).toContain("Block three, edited by A.");

    expect(await a.yDocExists()).toBe(true);
    await a.endSession();
    await b.endSession();
    expect(await a.yDocExists()).toBe(false);
    expect(await b.yDocExists()).toBe(false);
  });
});

describe("sync spike step 4: outside edit mid-session (§3.2.4)", () => {
  it("an outside write that maps applies live to the other device", async () => {
    const { a, b } = await devices();
    sync(a, b);
    const outside = "Block one.\n\nBlock two, changed outside Gumply.\n\nBlock three.";
    const result = await a.outsideEdit(outside);
    expect(result.mapped).toBe(true);
    sync(a, b);
    expect(b.serialize()).toContain("Block two, changed outside Gumply.");
    expect(b.serialize()).toContain("Block one.\n\n");
    expect((await a.historyVersions())).toHaveLength(1);
  });

  it("an outside write that does not map becomes a conflict copy", async () => {
    const { a, b } = await devices();
    sync(a, b);
    const outside = `${BASE}\n\nInserted outside.`;
    const result = await a.outsideEdit(outside);
    expect(result.mapped).toBe(false);
    expect(result.conflict).toBeDefined();
    expect(await readFile(result.conflict!, "utf8")).toBe(outside);
    sync(a, b);
    expect(a.serialize()).toBe(BASE);
    expect(b.serialize()).toBe(BASE);
  });
});
