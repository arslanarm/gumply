import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GalleryResponse } from "@gumply/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupVaults, createTestServer, getJson } from "./helpers";

let stateDir: string;
const previousState = process.env.XDG_STATE_HOME;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "gumply-gallery-state-"));
  process.env.XDG_STATE_HOME = stateDir;
});

afterEach(async () => {
  if (previousState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = previousState;
  await cleanupVaults();
  await rm(stateDir, { recursive: true, force: true });
});

/** A PNG whose header the server can read (the pixels don't matter). */
function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

describe("GET /api/gallery (#6iqdzmnp)", () => {
  it("returns one tile per image from page embeds and covers, and never board images", async () => {
    const { app, store, dir } = await createTestServer();
    await mkdir(join(dir, "attachments"), { recursive: true });
    await writeFile(join(dir, "attachments", "a.png"), png(640, 480));
    await writeFile(join(dir, "attachments", "b.png"), png(100, 200));
    await writeFile(join(dir, "attachments", "board.png"), png(10, 10));

    await mkdir(join(dir, "Trips"), { recursive: true });
    await writeFile(
      join(dir, "Trips", "Alps.md"),
      [
        "---",
        "tags: [travel]",
        'cover: "[[attachments/b.png]]"',
        "---",
        "![](../attachments/a.png)",
        "",
      ].join("\n"),
    );
    await writeFile(join(dir, "Work.md"), ["---", "tags: [work]", "---", "![[a.png]]", ""].join("\n"));
    await writeFile(
      join(dir, "Map.canvas"),
      JSON.stringify({
        nodes: [{ id: "n1", type: "file", file: "attachments/board.png", x: 0, y: 0, width: 100, height: 100 }],
        edges: [],
      }),
    );
    await store.rescan();

    const response = await app.request("/api/gallery");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-gumply-gallery")).toBeTruthy();
    const gallery = (await response.json()) as GalleryResponse;
    const byPath = new Map(gallery.items.map((item) => [item.path, item]));

    expect([...byPath.keys()].sort()).toEqual(["attachments/a.png", "attachments/b.png"]);
    const a = byPath.get("attachments/a.png")!;
    expect(a).toMatchObject({ width: 640, height: 480, pageCount: 2 });
    expect(a.pages.map((page) => page.id).sort()).toEqual(["Trips/Alps", "Work"]);
    expect(a.fileModified).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const cover = byPath.get("attachments/b.png")!;
    expect(cover).toMatchObject({ width: 100, height: 200, pageCount: 1 });
    expect(cover.pages[0]!.id).toBe("Trips/Alps");
    expect(byPath.has("attachments/board.png")).toBe(false);
  });

  it("filters by q, folder and tag, and pages with a cursor", async () => {
    const { app, store, dir } = await createTestServer();
    await mkdir(join(dir, "attachments"), { recursive: true });
    await writeFile(join(dir, "attachments", "beach.png"), png(10, 10));
    await writeFile(join(dir, "attachments", "desk.png"), png(20, 20));
    await mkdir(join(dir, "Trips"), { recursive: true });
    await writeFile(join(dir, "Trips", "Holiday.md"), ["---", "tags: [travel]", "---", "![[beach.png]]", ""].join("\n"));
    await writeFile(join(dir, "Office.md"), ["---", "tags: [work]", "---", "![[desk.png]]", ""].join("\n"));
    await store.rescan();

    const beach = (await getJson<GalleryResponse>(app, "/api/gallery?q=holi")).items;
    expect(beach.map((item) => item.path)).toEqual(["attachments/beach.png"]);
    expect((await getJson<GalleryResponse>(app, "/api/gallery?folder=Trips")).items.map((item) => item.path)).toEqual([
      "attachments/beach.png",
    ]);
    expect((await getJson<GalleryResponse>(app, "/api/gallery?tag=work")).items.map((item) => item.path)).toEqual([
      "attachments/desk.png",
    ]);

    const first = await getJson<GalleryResponse>(app, "/api/gallery?limit=1");
    expect(first.items).toHaveLength(1);
    // The cursor carries the gallery's version: `<version>.<offset>`.
    expect(first.nextCursor).toMatch(/\.1$/);
    const second = await getJson<GalleryResponse>(app, `/api/gallery?limit=1&cursor=${first.nextCursor}`);
    expect(second.items[0]!.path).not.toBe(first.items[0]!.path);
    // A cursor from another version restarts at the top, so the same tile returns.
    const restarted = await getJson<GalleryResponse>(app, "/api/gallery?limit=1&cursor=other.1");
    expect(restarted.items[0]!.path).toBe(first.items[0]!.path);
  });

  it("moves the version and the list when an existing page's embed, tag or cover changes", async () => {
    const { app, store, dir } = await createTestServer();
    await mkdir(join(dir, "attachments"), { recursive: true });
    await writeFile(join(dir, "attachments", "a.png"), png(10, 10));
    await writeFile(join(dir, "attachments", "b.png"), png(20, 20));
    await writeFile(join(dir, "Work.md"), "no image yet\n");
    await store.rescan();

    const gallery = async () => {
      const response = await app.request("/api/gallery?limit=50");
      const body = (await response.json()) as GalleryResponse;
      return { version: response.headers.get("x-gumply-gallery"), paths: body.items.map((item) => item.path) };
    };

    const empty = await gallery();
    expect(empty.paths).toEqual([]);

    await store.update("Work", { content: "![[a.png]]\n" });
    const added = await gallery();
    expect(added.version).not.toBe(empty.version);
    expect(added.paths).toEqual(["attachments/a.png"]);

    await store.update("Work", { content: "no image yet\n" });
    const removed = await gallery();
    expect(removed.version).not.toBe(added.version);
    expect(removed.paths).toEqual([]);

    await store.update("Work", { tags: ["travel"] });
    const tagged = await gallery();
    expect(tagged.version).not.toBe(removed.version);
    await store.update("Work", { tags: [] });
    const untagged = await gallery();
    expect(untagged.version).not.toBe(tagged.version);

    // A cover added then removed outside Gumply: the watcher's rescan moves it too.
    await writeFile(join(dir, "Work.md"), '---\ncover: "[[b.png]]"\n---\nno image yet\n');
    await store.rescan();
    const covered = await gallery();
    expect(covered.version).not.toBe(untagged.version);
    expect(covered.paths).toEqual(["attachments/b.png"]);

    await writeFile(join(dir, "Work.md"), "no image yet\n");
    await store.rescan();
    const uncovered = await gallery();
    expect(uncovered.version).not.toBe(covered.version);
    expect(uncovered.paths).toEqual([]);
  });

  it("moves the version when a tag is renamed, so the new tag filter finds the tile", async () => {
    const { app, store, dir } = await createTestServer();
    await mkdir(join(dir, "attachments"), { recursive: true });
    await writeFile(join(dir, "attachments", "a.png"), png(10, 10));
    await writeFile(join(dir, "Work.md"), ["---", "tags: [trip]", "---", "![[a.png]]", ""].join("\n"));
    await store.rescan();

    const before = await app.request("/api/gallery?tag=trip");
    expect(((await before.json()) as GalleryResponse).items.map((item) => item.path)).toEqual(["attachments/a.png"]);
    const beforeVersion = before.headers.get("x-gumply-gallery");

    const result = await store.renameTag("trip", "travel");
    expect(result.rewrittenPages).toContain("Work");

    const after = await app.request("/api/gallery?tag=travel");
    expect(after.headers.get("x-gumply-gallery")).not.toBe(beforeVersion);
    expect(((await after.json()) as GalleryResponse).items.map((item) => item.path)).toEqual(["attachments/a.png"]);
    const old = await app.request("/api/gallery?tag=trip");
    expect(((await old.json()) as GalleryResponse).items).toEqual([]);
  });
});
