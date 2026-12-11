import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { historyDir, readHistory, saveVersion } from "../src/history";
import { cleanupVaults, createTestServer } from "./helpers";

// #8f59xcxa: after a live session, History names the devices the page was edited with.
afterEach(cleanupVaults);

const entries = async (dir: string, id: string) => (await readHistory(historyDir(dir, id))).entries;

describe("a live session's History version", () => {
  it("is kept over equal bytes as a sync version naming the other devices", async () => {
    const { store, dir } = await createTestServer();
    await writeFile(join(dir, "Plan.md"), "one\n");
    await store.rescan();
    // Autosave already saved the session's final bytes as this device's own ("You") version.
    await saveVersion(dir, { id: "Plan", ext: "md", bytes: await readFile(join(dir, "Plan.md")), version: "v1", source: "app" });
    const before = await entries(dir, "Plan");
    const newest = before[before.length - 1]!;
    expect(newest.source).toBe("app");

    expect(await store.saveLiveVersion({ path: "Plan.md", client: "Desktop, Laptop (Ann)" })).toBe(true);
    const after = await entries(dir, "Plan");
    expect(after).toHaveLength(before.length + 1);
    const live = after[after.length - 1]!;
    expect([live.source, live.reason, live.client]).toEqual(["sync", "live", "Desktop, Laptop (Ann)"]);
    expect(await readFile(join(historyDir(dir, "Plan"), live.file), "utf8")).toBe(await readFile(join(dir, "Plan.md"), "utf8"));
    expect(live.sha256).toBe(newest.sha256);

    // The same session recorded twice (an end and a close) is one version, not two.
    await store.saveLiveVersion({ path: "Plan.md", client: "Desktop, Laptop (Ann)" });
    expect(await entries(dir, "Plan")).toHaveLength(after.length);

    // A later session with other devices over the same bytes is its own version.
    await store.saveLiveVersion({ path: "Plan.md", client: "Phone" });
    const later = await entries(dir, "Plan");
    expect(later).toHaveLength(after.length + 1);
    expect(later[later.length - 1]!.client).toBe("Phone");
  });

  it("leaves the equal-bytes rule alone for every other version", async () => {
    const { dir } = await createTestServer();
    const bytes = Buffer.from("same\n");
    await saveVersion(dir, { id: "Note", ext: "md", bytes, version: "v1", source: "app" });
    await saveVersion(dir, { id: "Note", ext: "md", bytes, version: "v1", source: "app" });
    await saveVersion(dir, { id: "Note", ext: "md", bytes, version: "v1", source: "sync", reason: "sync", client: "Desktop" });
    await saveVersion(dir, { id: "Note", ext: "md", bytes, version: "v1", source: "app", reason: "live", client: "Desktop" });
    expect((await entries(dir, "Note")).map((entry) => entry.source)).toEqual(["app"]);
  });

  it("skips a page that is no longer there", async () => {
    const { store } = await createTestServer();
    expect(await store.saveLiveVersion({ path: "Gone.md", client: "Desktop" })).toBe(false);
  });
});
