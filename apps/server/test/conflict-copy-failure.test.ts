import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/temp-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/temp-files.js")>();
  return {
    ...actual,
    writeAtomic: vi.fn(async (file: string, data: string | Uint8Array, options?: Parameters<typeof actual.writeAtomic>[2]) => {
      if (file.includes("Gumply sync conflict")) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return actual.writeAtomic(file, data, options);
    }),
  };
});

import { VaultStore } from "../src/vault-store.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("#9gq4f5u7 Keep mine copy failure", () => {
  it("aborts Keep mine, leaves the disk unchanged, logs a code and tells the person", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-keep-fail-"));
    dirs.push(dir);
    const vault = new VaultStore(dir);
    await vault.init();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const page = await vault.create({ title: "Plan", content: "original" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(join(dir, "Plan.md"), "external body\n");
    await expect(
      vault.update(page.id, { content: "mine", expectedUpdated: page.updated, force: true }),
    ).rejects.toMatchObject({ status: 422, reason: "conflict-copy-kept-failed" });
    expect(await readFile(join(dir, "Plan.md"), "utf8")).toBe("external body\n");
    expect((await readdir(dir)).some((name) => name.includes("Gumply sync conflict"))).toBe(false);
    // The hidden local backup was kept, so the other side is not lost despite the failed save.
    expect(await readdir(join(dir, ".gumply", "conflicts"))).toHaveLength(1);
    expect(warn.mock.calls.some((args) => String(args[0]).includes("conflict_copy_keep_failed:EACCES"))).toBe(true);
  });
});
