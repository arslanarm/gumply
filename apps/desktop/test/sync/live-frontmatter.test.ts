import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseFrontmatter } from "@gumply/core";
import { mkdir } from "node:fs/promises";
import { VaultStore } from "../../../server/src/vault-store.js";
import { applyMappedFrontmatter, applyOutsideFrontmatter, writeMergedFrontmatter } from "../../src/sync/live-frontmatter.js";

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

describe("L-E3b frontmatter survives autosave and the end commit (Must C, real store)", () => {
  it("main's write updates the store, so autosaves before and after the session keep it", async () => {
    const root = join(dir, "vault-real");
    await mkdir(root, { recursive: true });
    const file = join(root, "Plan.md");
    await writeFile(file, "---\ntitle: Plan\ntags:\n  - old\n---\n\nBody\n");
    const store = new VaultStore(root);
    await store.init();
    const meta = store.list().find((page) => page.title === "Plan") ?? store.list()[0];
    expect(meta).toBeDefined();
    // Obsidian changes the tags on disk; the live map returns the merged frontmatter.
    await writeFile(file, "---\ntitle: Plan\ntags:\n  - new\n---\n\nBody\n");
    const beforeVersion = store.get(meta!.id).updated;
    await applyOutsideFrontmatter(store, file, { mapped: true, frontmatter: { title: "Plan", tags: ["new"] } });
    // The editor's next save carries the version main published (the rescanned updated);
    // with the old version it would 409.
    const published = store.get(meta!.id).updated;
    expect(published).not.toBe(beforeVersion);
    await expect(store.update(meta!.id, { content: "stale\n", expectedUpdated: beforeVersion })).rejects.toThrow(/changed on disk/i);
    // Autosave during the session goes through the store and must keep the new tags.
    await store.update(meta!.id, { content: "Body edited\n", expectedUpdated: published });
    expect(await readFile(file, "utf8")).toContain("- new");
    expect(await readFile(file, "utf8")).toContain("Body edited");
    // One more edit/autosave after the session must not revert it either.
    await store.update(meta!.id, { content: "Body again\n", expectedUpdated: store.get(meta!.id).updated });
    const text = await readFile(file, "utf8");
    expect(text).toContain("- new");
    expect(text).not.toContain("- old");
    expect(text).toContain("Body again");
    expect((await store.get(meta!.id)).title).toBe("Plan");
  });

  it("a mapped outside frontmatter change is kept through an autosave and the end commit", async () => {
    const file = join(dir, "Plan.md");
    // Outside write: Obsidian changed the tags; the live session maps it.
    await writeFile(file, "---\ntitle: Plan\ntags:\n  - new\n---\n\nBody\n");
    // The renderer's flush/autosave writes the body with the session's (stale) frontmatter.
    await writeFile(file, "---\ntitle: Plan\ntags:\n  - old\n---\n\nBody edited\n");
    // Main applies the merged frontmatter after the flush, before the end commit.
    await applyMappedFrontmatter(file, { mapped: true, frontmatter: { title: "Plan", tags: ["new"] } });
    const text = await readFile(file, "utf8");
    expect(text).toContain("- new");
    expect(text).not.toContain("- old");
    expect(text).toContain("Body edited");
    // The end commit reads this file; reading it again (the commit's view) keeps it.
    expect(await readFile(file, "utf8")).toContain("- new");
  });
});
