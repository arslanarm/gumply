import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SYNC_BYTES, scanVault } from "../../../src/sync/engine/scan.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function vault(files: Record<string, string | number>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gumply-scan-"));
  dirs.push(root);
  for (const [path, value] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, ".."), { recursive: true });
    if (typeof value === "number") {
      await writeFile(full, "");
      await truncate(full, value);
    } else await writeFile(full, value);
  }
  return root;
}

describe("scanVault (§6.1)", () => {
  it("refuses nested dot-names, node_modules and temp files; lists over-cap files", async () => {
    const root = await vault({
      "Plan.md": "kept\n",
      "Notes/.git/config": "no",
      "Notes/.DS_Store": "no",
      "Projects/.stfolder": "no",
      "node_modules/pkg/index.js": "no",
      "Notes/.~gumply-123.tmp": "no",
      ".trash/t/.DS_Store": "trashed dot names are still synced",
      "big.bin": MAX_SYNC_BYTES + 1,
    });
    const scan = await scanVault(root);
    expect(scan.files.map((file) => file.path).sort()).toEqual([".trash/t/.DS_Store", "Plan.md"]);
    expect(scan.tooLarge).toEqual(["big.bin"]);
  });
});

describe("scan empty folders", () => {
  it("counts a folder holding only unsynced dot files as empty", async () => {
    const root = await vault({ "Notes/.DS_Store": "junk", "Temp/.~gumply-1.tmp": "junk", "Real/Plan.md": "x" });
    const scan = await scanVault(root);
    expect([...scan.folders].sort()).toEqual(["Notes", "Temp"]);
  });
});

describe("scan hash reuse", () => {
  it("reuses the hash when size and mtime are unchanged and the mtime is not racy", async () => {
    const root = await vault({ "Plan.md": "same\n" });
    const info = await (await import("node:fs/promises")).lstat(join(root, "Plan.md"));
    let reads = 0;
    const cache = new Map([["Plan.md", { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, hash: "cached", scanAt: info.mtimeMs - 10_000 }]]);
    const scan = await scanVault(root, cache, info.mtimeMs, async () => {
      reads += 1;
      return Buffer.from("same\n");
    });
    expect(reads).toBe(0);
    expect(scan.files[0]).toMatchObject({ path: "Plan.md", hash: "cached" });
    expect(scan.files[0]!.bytes).toBeUndefined();
  });

  it("re-hashes a same-size edit with a new mtime", async () => {
    const root = await vault({ "Plan.md": "aaaa" });
    const old = await (await import("node:fs/promises")).lstat(join(root, "Plan.md"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeFile(join(root, "Plan.md"), "bbbb");
    let reads = 0;
    const cache = new Map([["Plan.md", { size: old.size, mtimeMs: old.mtimeMs, ctimeMs: old.ctimeMs, ino: old.ino, hash: "cached", scanAt: old.mtimeMs - 10_000 }]]);
    const scan = await scanVault(root, cache, Date.now(), async () => {
      reads += 1;
      return Buffer.from("bbbb");
    });
    expect(reads).toBe(1);
    expect(scan.files[0]!.hash).not.toBe("cached");
    expect(scan.files[0]!.bytes).toBeDefined();
  });

  it("re-hashes a racy-stat edit inside the 2 s window", async () => {
    const root = await vault({ "Plan.md": "same\n" });
    const info = await (await import("node:fs/promises")).lstat(join(root, "Plan.md"));
    let reads = 0;
    const cache = new Map([["Plan.md", { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, hash: "cached", scanAt: info.mtimeMs }]]);
    await scanVault(root, cache, info.mtimeMs, async () => {
      reads += 1;
      return Buffer.from("same\n");
    });
    expect(reads).toBe(1);
  });
});

  it("re-hashes a same-size file whose mtime was preserved but ctime changed", async () => {
    const root = await vault({ "Plan.md": "aaaa" });
    const fs = await import("node:fs/promises");
    const old = await fs.lstat(join(root, "Plan.md"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(join(root, "Plan.md"), "bbbb");
    await fs.utimes(join(root, "Plan.md"), old.atime, old.mtime);
    let reads = 0;
    const cache = new Map([["Plan.md", { size: old.size, mtimeMs: old.mtimeMs, ctimeMs: old.ctimeMs, ino: old.ino, hash: "cached", scanAt: old.mtimeMs - 10_000 }]]);
    const scan = await scanVault(root, cache, Date.now(), async () => {
      reads += 1;
      return Buffer.from("bbbb");
    });
    expect(reads).toBe(1);
    expect(scan.files[0]!.hash).not.toBe("cached");
  });
