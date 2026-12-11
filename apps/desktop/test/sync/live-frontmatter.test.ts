import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseFrontmatter } from "@gumply/core";
import { applyMappedFrontmatter, writeMergedFrontmatter } from "../../src/sync/live-frontmatter.js";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "gumply-live-fm-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("L-E3b merged frontmatter (Should 1)", () => {
  it("writes the merged frontmatter and keeps the body", async () => {
    const file = join(dir, "Page.md");
    await writeFile(file, "---\ntitle: Old\ntags: []\n---\n\nAlpha\n\nBeta\n");
    await writeMergedFrontmatter(file, { title: "New", tags: ["x"] });
    const text = await readFile(file, "utf8");
    const parsed = parseFrontmatter(text);
    expect(parsed.frontmatter.title).toBe("New");
    expect(parsed.frontmatter.tags).toEqual(["x"]);
    expect(parsed.content.trim()).toBe("Alpha\n\nBeta");
    expect(text).not.toContain("title: Old");
  });

  it("applies a mapped result's frontmatter and skips the copy (Should 1)", async () => {
    const file = join(dir, "Page2.md");
    await writeFile(file, "---\ntitle: Old\n---\n\nBody\n");
    const wrote = await applyMappedFrontmatter(file, { mapped: true, frontmatter: { title: "FromObsidian" } });
    expect(wrote).toBe(true);
    expect((await readFile(file, "utf8"))).toContain("title: FromObsidian");
    // A mapped result without frontmatter does not write.
    expect(await applyMappedFrontmatter(file, { mapped: true })).toBe(false);
  });
});
