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
