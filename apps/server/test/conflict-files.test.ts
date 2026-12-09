import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { VaultStore } from "../src/vault-store";
import { cleanupVaults, createTestServer, jsonRequest } from "./helpers";

/**
 * plan/sync §13.3 U6: `POST /api/files/reveal` and `/api/files/trash` for
 * Gumply Sync conflict copies and `.gumply/conflicts/` backups. Both refuse
 * anything outside the vault; trash goes through the store's Trash with
 * `source: "conflict-copy"`, never a raw unlink.
 */

const extraDirs: string[] = [];
afterEach(async () => {
  await Promise.all(extraDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
afterEach(cleanupVaults);

const ATTACHMENT = "attachments/photo (Gumply sync conflict 2026-12-08 101500 Laptop).png";
const BACKUP = ".gumply/conflicts/settings-1765180800000.json";

async function vault(): Promise<{ dir: string; store: VaultStore; app: ReturnType<typeof createApp>; revealed: string[] }> {
  const { dir } = await createTestServer();
  for (const file of [ATTACHMENT, "attachments/photo.png", BACKUP, ".gumply/conflicts/sub/x-1765180800000.json", ".gumply/conflicts/not-a-backup.txt", "Note.md"]) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), "bytes", "utf8");
  }
  const store = new VaultStore(dir);
  await store.init();
  const revealed: string[] = [];
  const app = createApp({ vaultPath: dir, store, revealFile: (absolute) => revealed.push(absolute) });
  return { dir, store, app, revealed };
}

const reveal = (app: ReturnType<typeof createApp>, path: unknown) => jsonRequest(app, "POST", "/api/files/reveal", { path });
const trash = (app: ReturnType<typeof createApp>, path: unknown) => jsonRequest(app, "POST", "/api/files/trash", { path });

describe("POST /api/files/reveal", () => {
  it("reveals an attachment copy and a backup, and only inside the vault", async () => {
    const { app, dir, revealed } = await vault();
    for (const path of [ATTACHMENT, BACKUP, "Note.md"]) {
      const response = await reveal(app, path);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ revealed: true, path: join(await realpath(dir), path) });
    }
    expect(revealed).toHaveLength(3);

    expect((await reveal(app, "/etc/passwd")).status).toBe(400);
    expect((await reveal(app, "../outside.png")).status).toBe(400);
    expect((await reveal(app, "attachments/../../outside.png")).status).toBe(400);
    expect((await reveal(app, ".trash/abc/Note.md")).status).toBe(400);
    expect((await reveal(app, ".gumply/history/Note/index.jsonl")).status).toBe(400);
    expect((await reveal(app, "attachments")).status).toBe(400);
    expect((await reveal(app, "missing.png")).status).toBe(404);
    expect((await reveal(app, 42)).status).toBe(400);
  });

  it("refuses a symlink, and a link that leaves the vault", async () => {
    const { app, dir } = await vault();
    await symlink(join(dir, "Note.md"), join(dir, "attachments", "inside-link.png"));
    await symlink(join(tmpdir(), "somewhere-outside.png"), join(dir, "attachments", "outside-link.png"));
    expect((await reveal(app, "attachments/inside-link.png")).status).toBe(400);
    expect((await reveal(app, "attachments/outside-link.png")).status).toBe(400);
  });

  it("is a no-op in a browser: no desktop hook, nothing revealed", async () => {
    const { dir } = await createTestServer();
    await mkdir(join(dir, "attachments"), { recursive: true });
    await writeFile(join(dir, ATTACHMENT), "bytes", "utf8");
    const store = new VaultStore(dir);
    await store.init();
    const app = createApp({ vaultPath: dir, store });
    const response = await reveal(app, ATTACHMENT);
    expect(response.status).toBe(200);
    expect((await response.json()).revealed).toBe(false);
  });
});

describe("the page-list poll's conflict count (plan/sync §13.3 U6)", () => {
  it("counts attachment copies and one-level backups, never possible copies", async () => {
    const { app } = await vault();
    const response = await app.request("/api/pages");
    // attachments/photo (Gumply sync conflict …).png + .gumply/conflicts/settings-….json.
    expect(response.headers.get("x-gumply-conflicts")).toBe("2");
  });

  it("drops the count at once after trashing an attachment copy", async () => {
    const { app } = await vault();
    expect((await app.request("/api/pages")).headers.get("x-gumply-conflicts")).toBe("2");
    expect((await trash(app, ATTACHMENT)).status).toBe(200);
    expect((await app.request("/api/pages")).headers.get("x-gumply-conflicts")).toBe("1");
  });
});

describe("POST /api/files/trash", () => {
  it("moves an attachment copy through the Trash and logs source: conflict-copy", async () => {
    const { app, dir } = await vault();
    const response = await trash(app, ATTACHMENT);
    expect(response.status).toBe(200);
    const result = (await response.json()) as { path: string; trashId: string };
    expect(result.path).toBe(ATTACHMENT);
    expect(result.trashId).toMatch(/^[A-Za-z0-9-]+$/);

    await expect(readFile(join(dir, ATTACHMENT))).rejects.toMatchObject({ code: "ENOENT" });
    const entry = join(dir, ".trash", result.trashId);
    const meta = JSON.parse(await readFile(join(entry, "meta.json"), "utf8")) as { file: string };
    expect(meta.file).toBe(ATTACHMENT);
    expect(await readFile(join(entry, ATTACHMENT), "utf8")).toBe("bytes");

    const log = await readFile(join(dir, ".gumply", "delete-log.jsonl"), "utf8");
    expect(log.trim().split("\n").map((line) => JSON.parse(line) as { source: string; file: string })).toContainEqual(
      expect.objectContaining({ source: "conflict-copy", file: ATTACHMENT }),
    );
    // Nothing is ever unlinked: the Trash entry is the one Gumply made.
    expect(await readdir(join(dir, ".trash"))).toContain(result.trashId);
  });

  it("trashes a backup too, and refuses anything outside the vault", async () => {
    const { app, dir } = await vault();
    const response = await trash(app, BACKUP);
    expect(response.status).toBe(200);
    await expect(readFile(join(dir, BACKUP))).rejects.toMatchObject({ code: "ENOENT" });

    expect((await trash(app, "/etc/passwd")).status).toBe(400);
    expect((await trash(app, "../outside.png")).status).toBe(400);
    expect((await trash(app, ".obsidian/app.json")).status).toBe(400);
    expect((await trash(app, "missing.png")).status).toBe(404);
  });

  it("only deletes a conflict copy or a one-level backup; pages, plain files and nested files are refused", async () => {
    const { app, dir } = await vault();
    // A page: must go through resolve, never this route (it would skip History/removeNow).
    expect((await trash(app, "Note.md")).status).toBe(400);
    expect(await readFile(join(dir, "Note.md"), "utf8")).toBe("bytes");
    // A plain attachment is not a conflict copy.
    expect((await trash(app, "attachments/photo.png")).status).toBe(400);
    expect(await readFile(join(dir, "attachments/photo.png"), "utf8")).toBe("bytes");
    // Backups are exactly `.gumply/conflicts/<name>`, never deeper.
    expect((await trash(app, ".gumply/conflicts/sub/x-1765180800000.json")).status).toBe(400);
    expect(await readFile(join(dir, ".gumply/conflicts/sub/x-1765180800000.json"), "utf8")).toBe("bytes");
    expect((await trash(app, ".gumply/conflicts/not-a-backup.txt")).status).toBe(400);
  });

  it("records the move as Gumply's own write (isOwnWrite), not an unmarked change", async () => {
    const { app, store, dir } = await vault();
    expect((await trash(app, ATTACHMENT)).status).toBe(200);
    expect((store as unknown as { isOwnWrite(path: string): boolean }).isOwnWrite(join(dir, ATTACHMENT))).toBe(true);
  });

  it("marks both the real and the symlinked spelling of the vault path", async () => {
    const target = await mkdtemp(join(tmpdir(), "gumply-real-"));
    const linkParent = await mkdtemp(join(tmpdir(), "gumply-link-"));
    extraDirs.push(target, linkParent);
    const linkRoot = join(linkParent, "vault");
    await symlink(target, linkRoot, "dir");
    await mkdir(join(target, "attachments"), { recursive: true });
    await writeFile(join(target, ATTACHMENT), "bytes", "utf8");
    const store = new VaultStore(linkRoot);
    await store.init();
    const app = createApp({ vaultPath: linkRoot, store });

    expect((await trash(app, ATTACHMENT)).status).toBe(200);
    // The store is opened through a symlink, so the watcher's paths spell the
    // vault as `linkRoot`, while the file operation sees the real path.
    expect((store as unknown as { isOwnWrite(path: string): boolean }).isOwnWrite(join(linkRoot, ATTACHMENT))).toBe(true);
    store.stopWatching();
  });
});
