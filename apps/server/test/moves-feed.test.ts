import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_MOVES, MovesFeed } from "../src/moves-feed";
import { cleanupVaults, createPage, createTestServer, jsonRequest } from "./helpers";

// #h6pzsd34: the ring behind `GET /api/moves`, which carries graph pins across renames.
describe("moves feed (#h6pzsd34)", () => {
  const at = "2026-12-10T00:00:00.000Z";

  it("numbers moves in order per epoch, keeps non-ASCII paths, and ignores the same id", () => {
    const feed = new MovesFeed();
    expect(feed.note("Старое", "Новое 🌿", at)).toMatchObject({ seq: 1, from: "Старое", id: "Новое 🌿", at });
    expect(feed.note("Новое 🌿", "Папка/Новое 🌿", at)).toMatchObject({ seq: 2 });
    expect(feed.note("Same", "Same", at)).toBeNull();
    expect(feed.snapshot({ since: 0 })).toEqual({
      epoch: feed.epoch,
      seq: 2,
      moves: [
        { seq: 1, from: "Старое", id: "Новое 🌿", at },
        { seq: 2, from: "Новое 🌿", id: "Папка/Новое 🌿", at },
      ],
      reset: false,
    });
    // Two server runs get different epochs, so a stale cursor is rejected.
    expect(new MovesFeed().epoch).not.toBe(feed.epoch);
  });

  it("resumes after since, and bounds the ring to the newest MAX_MOVES moves", () => {
    const feed = new MovesFeed();
    for (let i = 0; i < MAX_MOVES + 7; i += 1) feed.note("o", `n${i}`, at);
    const resumed = feed.snapshot({ since: MAX_MOVES + 5 });
    expect(resumed.reset).toBe(false);
    expect(resumed.moves.map((move) => move.seq)).toEqual([MAX_MOVES + 6, MAX_MOVES + 7]);
    expect(resumed.seq).toBe(MAX_MOVES + 7);
  });

  it("asks for a reset when the cursor is absent, too old, or from another epoch", () => {
    const feed = new MovesFeed();
    for (let i = 0; i < MAX_MOVES + 1; i += 1) feed.note("o", `n${i}`, at);
    // No cursor: establish one, apply nothing.
    expect(feed.snapshot()).toMatchObject({ moves: [], reset: true, seq: MAX_MOVES + 1 });
    // Older than the ring's oldest entry (seq 2 after trimming): entries were missed.
    expect(feed.snapshot({ since: 0 })).toMatchObject({ moves: [], reset: true });
    // The newest in the ring resumes.
    expect(feed.snapshot({ since: MAX_MOVES })).toMatchObject({ reset: false });
    // Another server run's epoch is always a reset, even with a plausible since.
    expect(feed.snapshot({ since: MAX_MOVES, epoch: "old-run" })).toMatchObject({ moves: [], reset: true });
    expect(feed.snapshot({ since: MAX_MOVES, epoch: feed.epoch })).toMatchObject({ reset: false });
  });
});

// The route and the wiring: a real rename through the store reaches `GET /api/moves`.
describe("GET /api/moves (#h6pzsd34)", () => {
  afterEach(cleanupVaults);

  it("has nothing when nothing moved", async () => {
    const { app } = await createTestServer();
    expect(await baselineMoves(app)).toMatchObject({ reset: true, moves: [] });
    const body = await movesSince(app, 0, (await baselineMoves(app)).epoch);
    expect(body).toMatchObject({ reset: false, moves: [] });
  });

  it("reports an app rename and answers a cursor", async () => {
    const { app } = await createTestServer();
    const page = await createPage(app, { title: "Old", content: "Body" });
    const from = page.id as string;
    const renamed = await jsonRequest(app, "PUT", `/api/pages/${encodeURIComponent(from)}`, { title: "New" });
    expect(renamed.status).toBe(200);
    const to = ((await renamed.json()) as { id: string }).id;

    // No cursor: a baseline, so old moves are never replayed.
    const baseline = (await (await app.request("/api/moves")).json()) as { epoch: string; seq: number; reset: boolean; moves: unknown[] };
    expect(baseline).toMatchObject({ reset: true, moves: [] });
    expect(baseline.seq).toBeGreaterThan(0);

    const response = await app.request(`/api/moves?since=0&epoch=${encodeURIComponent(baseline.epoch)}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { epoch: string; reset: boolean; moves: Array<{ from: string; id: string }> };
    expect(body).toMatchObject({ epoch: baseline.epoch, reset: false });
    expect(body.moves).toContainEqual(expect.objectContaining({ from, id: to }));

    // A bad cursor is a clear 400.
    expect((await app.request("/api/moves?since=abc")).status).toBe(400);
    // A stale epoch and a since past the newest are resets: no partial replay.
    expect(await movesSince(app, 0, "another-run")).toMatchObject({ reset: true, moves: [] });
    expect(await movesSince(app, baseline.seq + 10, baseline.epoch)).toMatchObject({ reset: true, moves: [] });
  });

  it("picks up an external on-disk rename through the watcher", async () => {
    const { app, store, dir } = await createTestServer();
    const page = await createPage(app, { title: "Outside", content: "Body" });
    const from = page.id as string;
    // Renamed by another app: same inode, so one rescan pairs it (as the watcher does).
    await rename(join(dir, `${from}.md`), join(dir, "Outside renamed.md"));
    await store.rescan();

    const baseline = await baselineMoves(app);
    const body = await movesSince(app, 0, baseline.epoch);
    expect(body.reset).toBe(false);
    expect(body.moves).toContainEqual(expect.objectContaining({ from, id: "Outside renamed" }));
  });

  it("records an outside rename of a page that never had a history dir", async () => {
    const { app, store, dir } = await createTestServer();
    // A note made in Obsidian, imported or seeded: on disk, never edited in Gumply, so no `.gumply/history`.
    await writeFile(join(dir, "Alpha.md"), "Body\n");
    await store.rescan();
    await rename(join(dir, "Alpha.md"), join(dir, "Alpha synced.md"));
    await store.rescan();

    const baseline = await baselineMoves(app);
    const body = await movesSince(app, 0, baseline.epoch);
    expect(body.moves).toContainEqual(expect.objectContaining({ from: "Alpha", id: "Alpha synced" }));
  });

  it("carries a folder move's sub-pages (moveHistoryDir)", async () => {
    const { app } = await createTestServer();
    const garden = await createPage(app, { title: "Garden" });
    const basil = await createPage(app, { title: "Basil", parentId: garden.id as string });
    const target = await createPage(app, { title: "Target" });
    const moved = await jsonRequest(app, "POST", `/api/pages/${encodeURIComponent(garden.id as string)}/move`, { parentId: target.id });
    expect(moved.status).toBe(200);

    const baseline = await baselineMoves(app);
    const body = await movesSince(app, 0, baseline.epoch);
    expect(body.moves).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: garden.id, id: `Target/${garden.id}` }),
        expect.objectContaining({ from: basil.id, id: `Target/${basil.id}` }),
      ]),
    );
  });
});

interface MovesBody {
  epoch: string;
  seq: number;
  reset: boolean;
  moves: Array<{ seq: number; from: string; id: string; at: string }>;
}

async function baselineMoves(app: Parameters<typeof jsonRequest>[0]): Promise<MovesBody> {
  return (await (await app.request("/api/moves")).json()) as MovesBody;
}

async function movesSince(app: Parameters<typeof jsonRequest>[0], since: number, epoch: string): Promise<MovesBody> {
  const response = await app.request(`/api/moves?since=${since}&epoch=${encodeURIComponent(epoch)}`);
  expect(response.status).toBe(200);
  return (await response.json()) as MovesBody;
}
