/** #aa4fgpva: a device that linked the vault has each base's hash, not its bytes (probes by @opus-reviewer2). */
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createRuleHarness, text, type Device, type RuleHarness } from "./rules-harness.js";

let h: RuleHarness;
let offline = false;
beforeEach(async () => {
  offline = false;
  h = await createRuleHarness();
});
afterEach(async () => {
  await h.close();
});

const page = (one = "One.", two = "Two.", three = "Three.") => `---\ntags: []\n---\n\n${one}\n\n${two}\n\n${three}\n`;
const dropBase = (device: Device) => rm(join(device.binding, "base"), { recursive: true, force: true });
const visible = async (root: string) => (await readdir(root)).filter((name) => !name.startsWith("."));

/** B linked the vault (no cached base), merged A's edit, and couldn't send the result. */
async function unsentMerge() {
  const a = await h.device("A", { "P.md": page() });
  await a.sync.run();
  const b = await h.device("B", {}, {
    wrapRemote: (remote) => ({
      ...remote,
      postCommit: async (...args: Parameters<typeof remote.postCommit>) => {
        if (offline) throw new Error("offline");
        return remote.postCommit(...args);
      },
    }),
  });
  await b.sync.run();
  await dropBase(b);
  await writeFile(join(a.root, "P.md"), page("One A."));
  await a.sync.run();
  await writeFile(join(b.root, "P.md"), page("One.", "Two B."));
  offline = true;
  await expect(b.sync.run()).rejects.toThrow("offline");
  offline = false;
  expect(await text(join(b.root, "P.md"))).toBe(page("One A.", "Two B."));
  await writeFile(join(a.root, "P.md"), page("One A.", "Two.", "Three A."));
  await a.sync.run();
  return b;
}

it("keeps the fetched base, so the next round merges again", async () => {
  const b = await unsentMerge();
  expect((await b.sync.run()).conflictCopies).toEqual([]);
  expect(await visible(b.root)).toEqual(["P.md"]);
  expect(await text(join(b.root, "P.md"))).toBe(page("One A.", "Two B.", "Three A."));
});

it("makes a copy when the row's blob is no longer the base", async () => {
  const b = await unsentMerge();
  await dropBase(b);
  expect((await b.sync.run()).conflictCopies).toHaveLength(1);
  expect(await text(join(b.root, "P.md"))).toBe(page("One A.", "Two B."));
});
