import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PageInkDocument } from "@gumply/core";
import type { HistoryList, HistoryOrphan } from "../src/vault-store";
import { afterEach, describe, expect, it } from "vitest";
import { inkFile } from "../src/ink";
import { inkHistoryDir, readHistory } from "../src/history";
import { cleanupVaults, createPage, createTestServer, encodeId, getJson, jsonRequest } from "./helpers";

afterEach(cleanupVaults);

const enc = encodeURIComponent;

const ink: PageInkDocument = {
  version: 1,
  strokes: [
    {
      id: "s1",
      color: "1",
      width: 8,
      points: [
        [10, 20],
        [30, 40],
      ],
    },
  ],
};

async function putInk(app: Parameters<typeof getJson>[0], id: string, value: unknown = ink) {
  return jsonRequest(app, "PUT", `/api/ink/${enc(id)}`, { ink: value });
}

async function getInk(app: Parameters<typeof getJson>[0], id: string): Promise<PageInkDocument> {
  return (await getJson<{ ink: PageInkDocument }>(app, `/api/ink/${enc(id)}`)).ink;
}

const exists = (path: string) => stat(path).then(() => true, () => false);

describe("GET/PUT /api/ink/:id (#u5biwz4b)", () => {
  it("is empty for a page with no sidecar", async () => {
    const { app } = await createTestServer();
    await createPage(app, { title: "Plan" });
    expect(await getInk(app, "Plan")).toEqual({ version: 1, strokes: [] });
  });

  it("saves ink in the hidden sidecar and never writes the note", async () => {
    const { app, dir } = await createTestServer();
    await createPage(app, { title: "Plan", content: "Original body.\n" });
    const before = await readFile(join(dir, "Plan.md"));

    const response = await putInk(app, "Plan");
    expect(response.status).toBe(200);
    expect(((await response.json()) as { ink: PageInkDocument }).ink).toEqual(ink);
    expect(await getInk(app, "Plan")).toEqual(ink);

    // D37 / plan/page-ink: the note's bytes are unchanged by drawing.
    expect(await readFile(join(dir, "Plan.md"))).toEqual(before);
    expect(await exists(inkFile(dir, "Plan"))).toBe(true);
  });

  it("a new page at a path where an outside delete left ink starts clean", async () => {
    const { app, dir, store } = await createTestServer();
    await createPage(app, { title: "X", content: "Old body.\n" });
    await putInk(app, "X");
    await rm(join(dir, "X.md"));
    await store.rescan();

    await createPage(app, { title: "X" });
    expect(await getInk(app, "X")).toEqual({ version: 1, strokes: [] });
  });

  it("creating a board with a page's name keeps the page's ink", async () => {
    const { app, store } = await createTestServer();
    await createPage(app, { title: "Plan" });
    await putInk(app, "Plan");
    await store.createBoard({ title: "Plan" });
    expect(await getInk(app, "Plan")).toEqual(ink);
  });

  it("counts the bytes on disk against the 2 MB budget", async () => {
    const { app } = await createTestServer();
    await createPage(app, { title: "Big" });
    const points = Array.from({ length: 100_000 }, (_, i) => [123456.789 + i, 98765.432 + i]);
    const response = await putInk(app, "Big", { version: 1, strokes: [{ id: "s", width: 4, points }] });
    expect(response.status).toBe(413);
  });

  it("refuses to overwrite a sidecar written by a newer version", async () => {
    const { app, dir } = await createTestServer();
    await createPage(app, { title: "Future" });
    await mkdir(join(dir, ".gumply", "ink"), { recursive: true });
    await writeFile(inkFile(dir, "Future"), JSON.stringify({ version: 2, strokes: [] }));

    // The body says version 1 (a client that started from empty): the file on
    // disk still wins.
    expect((await putInk(app, "Future", { version: 1, strokes: [] })).status).toBe(409);
    expect((await putInk(app, "Future", { version: 2, strokes: [] })).status).toBe(409);
  });

  it("rejects a non-note page and a missing page", async () => {
    const { app, store } = await createTestServer();
    await store.createBoard({ title: "Map" });
    expect((await putInk(app, "Map.canvas")).status).toBe(400);
    expect((await putInk(app, "Nope")).status).toBe(404);
    expect((await jsonRequest(app, "PUT", `/api/ink/${enc("Map.canvas")}`, { ink: null })).status).toBe(400);
  });
});

describe("ink follows its page", () => {
  it("a rename moves the sidecar", async () => {
    const { app, dir } = await createTestServer();
    await createPage(app, { title: "Old" });
    await putInk(app, "Old");

    expect((await jsonRequest(app, "PUT", `/api/pages/${enc("Old")}`, { title: "New" })).status).toBe(200);
    expect(await getInk(app, "New")).toEqual(ink);
    expect(await exists(inkFile(dir, "Old"))).toBe(false);
    expect(await exists(inkFile(dir, "New"))).toBe(true);
  });

  it("a move moves the sidecar", async () => {
    const { app, dir } = await createTestServer();
    const folder = await createPage(app, { title: "Folder" });
    await createPage(app, { title: "Child", parentId: folder.id as string });
    await putInk(app, "Folder/Child");

    expect((await jsonRequest(app, "POST", `/api/pages/${enc("Folder/Child")}/move`, { parentId: null })).status).toBe(200);
    expect(await getInk(app, "Child")).toEqual(ink);
    expect(await exists(inkFile(dir, "Folder/Child"))).toBe(false);
    expect(await exists(inkFile(dir, "Child"))).toBe(true);
  });

  it("delete keeps the ink in the Trash entry and restore brings it back", async () => {
    const { app, dir } = await createTestServer();
    await createPage(app, { title: "Plan" });
    await putInk(app, "Plan");

    const trashId = ((await (await jsonRequest(app, "DELETE", `/api/pages/${enc("Plan")}`)).json()) as { trashId: string }).trashId;
    expect(await exists(inkFile(dir, "Plan"))).toBe(false);

    expect((await jsonRequest(app, "POST", `/api/trash/${enc(trashId)}/restore`)).status).toBe(200);
    expect(await getInk(app, "Plan")).toEqual(ink);
  });

  it("delete forever removes the sidecar", async () => {
    const { app, dir } = await createTestServer();
    await createPage(app, { title: "Plan" });
    await putInk(app, "Plan");

    const trashId = ((await (await jsonRequest(app, "DELETE", `/api/pages/${enc("Plan")}`)).json()) as { trashId: string }).trashId;
    expect((await jsonRequest(app, "DELETE", `/api/trash/${enc(trashId)}`)).status).toBe(200);
    expect(await exists(inkFile(dir, "Plan"))).toBe(false);
    expect(await exists(join(dir, ".trash", trashId))).toBe(false);
  });
});

describe("#fw5rrgsd: a page's drawings get History", () => {
  const empty: PageInkDocument = { version: 1, strokes: [] };
  const withStrokes = (ids: readonly string[]): PageInkDocument => ({
    version: 1,
    strokes: ids.map((id, index) => ({ id, width: 4, points: [[index, index], [index + 1, index + 1]] })),
  });

  async function inkVersionFiles(dir: string, id: string) {
    return (await readHistory(inkHistoryDir(dir, id))).entries;
  }

  it("erasing the strokes keeps the earlier drawing as an ink version", async () => {
    const { app, dir } = await createTestServer();
    await createPage(app, { title: "Plan" });
    await putInk(app, "Plan");
    await putInk(app, "Plan", empty);

    const versions = await inkVersionFiles(dir, "Plan");
    expect(versions).toHaveLength(1);
    const saved = JSON.parse(await readFile(join(inkHistoryDir(dir, "Plan"), versions[0]!.file), "utf8")) as PageInkDocument;
    expect(saved.strokes).toHaveLength(1);
    expect((await getInk(app, "Plan")).strokes).toEqual([]);
  });

  it("restoring a drawing version brings its strokes back, keeping the current ones first", async () => {
    const { app, dir } = await createTestServer();
    await createPage(app, { title: "Plan" });
    await putInk(app, "Plan");
    await putInk(app, "Plan", empty);

    const list = await getJson<HistoryList>(app, `/api/history/${enc("Plan")}`);
    expect(list.ink).toHaveLength(1);
    expect(list.ink[0]!.strokes).toBe(1);
    const response = await jsonRequest(app, "POST", `/api/history/${enc("Plan")}/${enc(list.ink[0]!.file)}/restore-ink`, {});
    expect(response.status).toBe(200);
    expect((await getInk(app, "Plan")).strokes).toHaveLength(1);
    // The erased (current) drawings are a version too, so the restore is undoable.
    expect((await inkVersionFiles(dir, "Plan")).length).toBeGreaterThanOrEqual(2);
  });

  it("a rename carries the ink versions, and restoring from the new name works", async () => {
    const { app, dir } = await createTestServer();
    await createPage(app, { title: "Old" });
    await putInk(app, "Old");
    await putInk(app, "Old", empty);

    expect((await jsonRequest(app, "PUT", `/api/pages/${enc("Old")}`, { title: "New" })).status).toBe(200);
    expect(await inkVersionFiles(dir, "New")).toHaveLength(1);
    expect(await inkVersionFiles(dir, "Old")).toHaveLength(0);

    const list = await getJson<HistoryList>(app, `/api/history/${enc("New")}`);
    expect(list.ink).toHaveLength(1);
    expect((await jsonRequest(app, "POST", `/api/history/${enc("New")}/${enc(list.ink[0]!.file)}/restore-ink`, {})).status).toBe(200);
    expect(await getInk(app, "New")).toEqual(ink);
  });

  it("ink versions follow the Trash and the set-aside/reclaim path", async () => {
    const { app } = await createTestServer();
    await createPage(app, { title: "Plan" });
    await putInk(app, "Plan");
    await putInk(app, "Plan", empty);
    const trashId = ((await (await jsonRequest(app, "DELETE", `/api/pages/${enc("Plan")}`)).json()) as { trashId: string }).trashId;

    // A new page of the name sets the old ink versions aside; it then moves away.
    await createPage(app, { title: "Plan" });
    await createPage(app, { title: "Other" });
    expect((await jsonRequest(app, "POST", `/api/pages/${enc("Plan")}/move`, { parentId: "Other" })).status).toBe(200);

    expect((await jsonRequest(app, "POST", `/api/trash/${enc(trashId)}/restore`, {})).status).toBe(200);
    const list = await getJson<HistoryList>(app, `/api/history/${enc("Plan")}`);
    expect(list.ink).toHaveLength(1);
    expect((await jsonRequest(app, "POST", `/api/history/${enc("Plan")}/${enc(list.ink[0]!.file)}/restore-ink`, {})).status).toBe(200);
    expect(await getInk(app, "Plan")).toEqual(ink);
  });

  it("coalescing never drops strokes drawn since the last ink version", async () => {
    const { app, dir } = await createTestServer();
    await createPage(app, { title: "Plan" });
    const first = Array.from({ length: 10 }, (_, i) => `s${i}`);
    const added = Array.from({ length: 30 }, (_, i) => `t${i}`);
    await putInk(app, "Plan", withStrokes(first));
    await putInk(app, "Plan", withStrokes(first.slice(0, 9))); // erase one: one version with 10 strokes
    await putInk(app, "Plan", withStrokes([...first.slice(0, 9), ...added])); // draw 30 more
    await putInk(app, "Plan", empty); // erase all, still under 5 minutes

    const saved: Array<Set<string>> = [];
    for (const entry of await inkVersionFiles(dir, "Plan")) {
      const doc = JSON.parse(await readFile(join(inkHistoryDir(dir, "Plan"), entry.file), "utf8")) as PageInkDocument;
      saved.push(new Set(doc.strokes.map((stroke) => stroke.id)));
    }
    expect(saved.some((ids) => added.every((id) => ids.has(id)))).toBe(true);
  });

  it("a new page at a path where an outside delete left ink keeps it as an ink-only orphan", async () => {
    const { app, dir, store } = await createTestServer();
    await createPage(app, { title: "Gone", content: "Body.\n" });
    await putInk(app, "Gone");
    await rm(join(dir, "Gone.md"));
    await store.rescan();

    await createPage(app, { title: "Gone" });
    expect((await getInk(app, "Gone")).strokes).toEqual([]);

    const orphans = await getJson<HistoryOrphan[]>(app, "/api/history-orphans");
    const orphan = orphans.find((item) => item.title === "Gone");
    expect(orphan).toBeDefined();
    const response = await jsonRequest(app, "POST", `/api/history-orphans/${enc(orphan!.key)}/restore`, {});
    expect(response.status).toBe(201);
    const restored = (await response.json()) as { id: string };
    expect(restored.id).toBe("Gone 2");
    expect(await getInk(app, "Gone 2")).toEqual(ink);
  });
});
