import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VaultStore } from "../../../../server/src/vault-store.js";
import { historyDir, readHistory } from "../../../../server/src/history.js";
import { applyDecision, type ApplyInput } from "../../../src/sync/engine/apply.js";
import { createVaultStoreSyncPort } from "../../../src/sync/engine/vault-store-port.js";
import { decide, type LocalVersion } from "../../../src/sync/engine/decide.js";
import type { ManifestEntry } from "../../../src/sync/engine/types.js";

const enc = new TextEncoder();
const B = (text: string) => enc.encode(text);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const local = (path: string, bytes: Uint8Array): LocalVersion => ({ path, kind: "page", hash: sha(bytes) });
const entry = (path: string, bytes: Uint8Array): ManifestEntry => ({
  fileId: path.replace(/\.md$/, ""),
  path,
  kind: "page",
  hash: sha(bytes),
  size: bytes.length,
  blobId: "b",
  epoch: 1,
});

async function vaultWith(files: Record<string, string>): Promise<{ dir: string; store: VaultStore }> {
  const dir = await mkdtemp(join(tmpdir(), "gumply-sync-e5-"));
  dirs.push(dir);
  for (const [path, contents] of Object.entries(files)) {
    const full = join(dir, path);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, contents);
  }
  const store = new VaultStore(dir);
  await store.init();
  return { dir, store };
}

function input(localPath: string, localBytes: Uint8Array, remoteBytes: Uint8Array, overrides: Partial<ApplyInput> = {}): ApplyInput {
  return {
    fileId: "Plan",
    local: local(localPath, localBytes),
    remote: entry(localPath, remoteBytes),
    remoteBytes,
    remoteDeviceName: "Laptop",
    now: new Date("2026-12-08T04:30:05Z"),
    ...overrides,
  };
}

const reasons = async (dir: string, id: string) => {
  const { entries } = await readHistory(historyDir(dir, id));
  return entries.map((version) => ({ source: version.source, reason: version.reason, client: version.client, sha256: version.sha256 }));
};

describe("apply against a real VaultStore", () => {
  it("fast-forward writes before-sync (old sha) then sync (client); sync coalesces, merge and before-sync never do", async () => {
    const old = "old\n";
    const { dir, store } = await vaultWith({ "Plan.md": old });
    const port = createVaultStoreSyncPort(store);
    await applyDecision(port, { action: "fast-forward", remote: entry("Plan.md", B("one\n")) }, input("Plan.md", B(old), B("one\n")));
    let history = await reasons(dir, "Plan");
    expect(history[0]).toMatchObject({ source: "sync", reason: "before-sync", sha256: sha(B(old)) });
    expect(history[1]).toMatchObject({ source: "sync", reason: "sync", client: "Laptop" });

    await applyDecision(port, { action: "fast-forward", remote: entry("Plan.md", B("two\n")) }, input("Plan.md", B("one\n"), B("two\n")));
    history = await reasons(dir, "Plan");
    expect(history.filter((version) => version.reason === "sync")).toHaveLength(1);

    await applyDecision(
      port,
      { action: "merge", remote: entry("Plan.md", B("two\n")) },
      input("Plan.md", B("two\n"), B("two\n"), { mergedBytes: B("merged\n") }),
    );
    history = await reasons(dir, "Plan");
    expect(history.filter((version) => version.reason === "before-sync")).toHaveLength(2);
    expect(history.filter((version) => version.reason === "merge")).toHaveLength(1);
    expect(history.find((version) => version.reason === "merge")).toMatchObject({ client: "Laptop", sha256: sha(B("merged\n")) });
  });

  it("a remote delete lands under the deleting device's original path, with meta, delete log sync and History trash", async () => {
    const bytes = "page\n";
    const { dir, store } = await vaultWith({ "Plan.md": bytes });
    const port = createVaultStoreSyncPort(store);
    await applyDecision(
      port,
      { action: "apply-move", remote: { ...entry(".trash/t1/Original.md", B(bytes)), fileId: "Plan" } },
      input("Plan.md", B(bytes), B(bytes), { remote: { ...entry(".trash/t1/Original.md", B(bytes)), fileId: "Plan" } }),
    );
    const meta = { id: "Plan", trashId: "t1", deleted: ["Plan"], deletedAt: "2026-12-08T04:30:05.000Z", file: "Original.md" };
    await applyDecision(port, { action: "download", remote: { ...entry(".trash/t1/meta.json", B(JSON.stringify(meta))), kind: "file" } }, {
      fileId: "meta",
      local: null,
      remoteBytes: B(JSON.stringify(meta)),
      remoteDeviceName: "Laptop",
    });

    expect(await readFile(join(dir, ".trash/t1/Original.md"), "utf8")).toBe(bytes);
    expect(JSON.parse(await readFile(join(dir, ".trash/t1/meta.json"), "utf8"))).toMatchObject({ file: "Original.md" });
    const log = (await readFile(join(dir, ".gumply/delete-log.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { source: string; file: string });
    expect(log.at(-1)).toMatchObject({ source: "sync", file: "Original.md" });
    expect(await reasons(dir, "Plan")).toContainEqual(expect.objectContaining({ source: "sync", reason: "trash" }));
  });

  it("a remote rename writes the History move line and the history folder follows", async () => {
    const { dir, store } = await vaultWith({});
    await store.create({ title: "Old", content: "first\n" });
    await store.update("Old", { content: "page\n" });
    await store.syncMove("Old.md", "New.md", "rename");
    expect(await readFile(join(dir, "New.md"), "utf8")).toContain("page");
    const { moves } = await readHistory(historyDir(dir, "New"));
    expect(moves.at(-1)).toMatchObject({ event: "rename", from: "Old", id: "New" });
  });

  it("a sync write is ours: a rescan adds no external version and serves the new text", async () => {
    const old = "old\n";
    const { dir, store } = await vaultWith({ "Plan.md": old });
    const port = createVaultStoreSyncPort(store);
    await applyDecision(port, { action: "fast-forward", remote: entry("Plan.md", B("new\n")) }, input("Plan.md", B(old), B("new\n")));
    await store.rescan();
    expect((await store.get("Plan")).content).toContain("new");
    const history = await reasons(dir, "Plan");
    expect(history.some((version) => version.source === "external")).toBe(false);
    expect(history.find((version) => version.reason === "sync")).toMatchObject({ source: "sync", client: "Laptop" });
  });

  it("isGumplysBytes matches the exact bytes Gumply wrote, and a moved-but-unwritten file", async () => {
    const old = "old\n";
    const { dir, store } = await vaultWith({ "Plan.md": old });
    const port = createVaultStoreSyncPort(store);
    await applyDecision(port, { action: "fast-forward", remote: entry("Plan.md", B("gumply\n")) }, input("Plan.md", B(old), B("gumply\n")));
    expect(store.isGumplysBytes("Plan.md", store.contentHash(B("gumply\n")), "replace")).toBe(true);
    expect(store.isGumplysBytes("Plan.md", store.contentHash(B("script\n")), "replace")).toBe(false);

    // A page Gumply never wrote, renamed through the store: the move is ours.
    const other = await vaultWith({ "Untouched.md": "same bytes\n" });
    await other.store.update("Untouched", { title: "Moved" });
    expect(other.store.isGumplysBytes("Moved.md", other.store.contentHash(B("same bytes\n")), "move")).toBe(true);
    await writeFile(join(other.dir, "Moved.md"), "script\n");
    await other.store.rescan();
    expect(other.store.isGumplysBytes("Moved.md", other.store.contentHash(B("script\n")), "move")).toBe(false);

    // Script overwrite, watcher re-read, then Gumply renames: the script's
    // replace is not Gumply's, but the move is.
    const moved = await vaultWith({ "P.md": "gumply\n" });
    const movedPort = createVaultStoreSyncPort(moved.store);
    await movedPort.write({ path: "P.md", bytes: B("gumply\n"), kind: "page", history: "none", client: "Laptop" });
    await writeFile(join(moved.dir, "P.md"), "script\n");
    await moved.store.rescan();
    await moved.store.syncMove("P.md", "Q.md", "rename");
    const scriptHash = moved.store.contentHash(B("script\n"));
    expect(moved.store.isGumplysBytes("Q.md", scriptHash, "replace")).toBe(false);
    expect(moved.store.isGumplysBytes("Q.md", scriptHash, "move")).toBe(true);
  });

  it("downloads a new page with one sync version and the client", async () => {
    const { dir, store } = await vaultWith({});
    const port = createVaultStoreSyncPort(store);
    const bytes = B("new page\n");
    await applyDecision(port, { action: "download", remote: entry("New.md", bytes) }, { fileId: "New", local: null, remoteBytes: bytes, remoteDeviceName: "Laptop" });
    expect((await store.get("New")).content).toContain("new page");
    expect(await reasons(dir, "New")).toContainEqual(expect.objectContaining({ source: "sync", reason: "sync", client: "Laptop" }));
  });

  it("an app update and a sync write on one page serialize; no torn bytes", async () => {
    const old = "old\n";
    const { dir, store } = await vaultWith({ "Plan.md": old });
    const port = createVaultStoreSyncPort(store);
    const [page] = await Promise.all([
      store.update("Plan", { content: "app\n" }),
      port.write({ path: "Plan.md", bytes: B("sync\n"), kind: "page", history: "sync-before", client: "Laptop" }),
    ]);
    const onDisk = await readFile(join(dir, "Plan.md"), "utf8");
    expect(onDisk === "sync\n" || onDisk.includes("app")).toBe(true);
    expect(page.id).toBe("Plan");
    const { entries } = await readHistory(historyDir(dir, "Plan"));
    const versions = await Promise.all(entries.map((entry) => readFile(join(historyDir(dir, "Plan"), entry.file), "utf8")));
    if (onDisk === "sync\n") expect(versions.some((bytes) => bytes.includes("app"))).toBe(true);
    else expect(versions).toContain("sync\n");
  });

  it("a real-store crash re-run records only the base", async () => {
    const old = "old\n";
    const { dir, store } = await vaultWith({ "Plan.md": old });
    const port = createVaultStoreSyncPort(store);
    await applyDecision(port, { action: "fast-forward", remote: entry("Plan.md", B("new\n")) }, input("Plan.md", B(old), B("new\n")));
    const before = await reasons(dir, "Plan");
    const retry = decide({
      fileId: "Plan",
      base: { hash: sha(B(old)), path: "Plan.md" },
      local: local("Plan.md", B("new\n")),
      remote: entry("Plan.md", B("new\n")),
    });
    expect(retry).toEqual([{ action: "record-base" }]);
    await applyDecision(port, retry[0]!, { fileId: "Plan", local: local("Plan.md", B("new\n")), remoteDeviceName: "Laptop" });
    expect(await reasons(dir, "Plan")).toEqual(before);
  });

  it("the conflict backup uses the store's naming and exact bytes", async () => {
    const { dir, store } = await vaultWith({});
    const port = createVaultStoreSyncPort(store);
    const bytes = B("local settings\n");
    await port.writeConflictBackup(".gumply/graph.json", "settings", bytes, new Date("2026-12-08T04:30:05Z"));
    const files = await readdir(join(dir, ".gumply/conflicts"));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^graph-json-\d+\.json$/);
    expect(await readFile(join(dir, ".gumply/conflicts", files[0]!), "utf8")).toBe("local settings\n");
  });

  it("a full apply round leaves no sync state in the tree", async () => {
    const old = "old\n";
    const { dir, store } = await vaultWith({ "Plan.md": old });
    const port = createVaultStoreSyncPort(store);
    await applyDecision(port, { action: "fast-forward", remote: entry("Plan.md", B("new\n")) }, input("Plan.md", B(old), B("new\n")));
    const paths: string[] = [];
    const walk = async (at: string) => {
      for (const item of await readdir(at, { withFileTypes: true })) {
        const full = join(at, item.name);
        paths.push(relative(dir, full).split("\\").join("/"));
        if (item.isDirectory()) await walk(full);
      }
    };
    await walk(dir);
    const allowed = new Set([".gumply", ".gumply/history"]);
    expect(paths.filter((path) => !allowed.has(path) && !path.startsWith(".gumply/history/") && !path.startsWith(".trash/")).sort()).toEqual(["Plan.md"]);
  });

  it("trashWrite never overwrites the live path or recreates its folder", async () => {
    const { dir, store } = await vaultWith({ "Folder/pic.bin": "keep\n" });
    await store.syncTrashWrite({ to: ".trash/t2/Folder/pic.bin", bytes: B("old\n"), fileId: "pic", client: "Laptop" });
    expect(await readFile(join(dir, "Folder/pic.bin"), "utf8")).toBe("keep\n");
    await store.syncTrashWrite({ to: ".trash/t3/Gone/Plan.md", bytes: B("gone\n"), fileId: "Plan", client: "Laptop" });
    expect(existsSync(join(dir, "Gone"))).toBe(false);
    const meta = JSON.parse(await readFile(join(dir, ".trash/t3/meta.json"), "utf8")) as { file: string };
    expect(meta.file).toBe("Gone/Plan.md");
    const { entries } = await readHistory(historyDir(dir, "Gone/Plan"));
    expect(entries.some((entry) => entry.reason === "trash")).toBe(true);
  });

  it("a page written by trashWrite restores with its page id and History", async () => {
    const { dir, store } = await vaultWith({});
    await store.syncTrashWrite({ to: ".trash/t9/Page.md", bytes: B("page\n"), fileId: "sync-id", client: "Laptop" });
    const { entries } = await readHistory(historyDir(dir, "Page"));
    expect(entries.some((entry) => entry.reason === "trash")).toBe(true);
    await store.restore("t9");
    expect(await readFile(join(dir, "Page.md"), "utf8")).toBe("page\n");
  });

  it("trashWrite puts bytes into a new Trash entry through the real store", async () => {
    const { dir, store } = await vaultWith({});
    await store.syncTrashWrite({
      to: ".trash/t1/Folder/pic.bin",
      bytes: B("attachment\n"),
      fileId: "pic",
      client: "Laptop",
    });
    expect(await readFile(join(dir, ".trash/t1/Folder/pic.bin"), "utf8")).toBe("attachment\n");
    expect(await readFile(join(dir, "Folder/pic.bin"), "utf8").catch(() => null)).toBeNull();
  });
});
