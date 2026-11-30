import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PageInkDocument } from "@gumply/core";
import { afterEach, describe, expect, it } from "vitest";
import { inkFile } from "../src/ink";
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
