import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendDeleteLog,
  DELETE_LOG_FILE,
  DELETE_LOG_MAX_BYTES,
  DELETE_LOG_MAX_LINES,
  deleteSource,
} from "../src/delete-log";
import { cleanupVaults, createTestServer } from "./helpers";

afterEach(cleanupVaults);

const logPath = (dir: string) => join(dir, DELETE_LOG_FILE);
const readLines = async (dir: string) =>
  (await readFile(logPath(dir), "utf8")).trim().split("\n").filter((line) => line.length > 0);

describe("delete log (#2cj8pk4g)", () => {
  it("appends a line per Trash action with the page's path, Trash id and source", async () => {
    const { dir, store } = await createTestServer();
    const page = await store.create({ title: "Notes", content: "x" });

    const result = await store.remove(page.id, { source: "sidebar" });

    const lines = await readLines(dir);
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      id: "Notes",
      file: "Notes.md",
      trashId: result.trashId,
      source: "sidebar",
    });
    expect(entry.time).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("accepts every source and logs an unknown one as api", async () => {
    const sources = [
      "sidebar",
      "header/menu",
      "palette",
      "keyboard",
      "mcp",
      "conflict-copy",
      "database",
      "api",
    ];
    for (const source of sources) expect(deleteSource(source)).toBe(source);
    expect(deleteSource("somewhere-else")).toBe("api");
    expect(deleteSource(undefined)).toBe("api");
  });

  it("a delete still succeeds when the log can't be written", async () => {
    const { dir, store } = await createTestServer();
    // A directory where the file belongs: every log write fails, and the delete must not.
    await mkdir(logPath(dir), { recursive: true });
    const page = await store.create({ title: "Still trashed" });

    await expect(store.remove(page.id, { source: "sidebar" })).resolves.toMatchObject({
      deleted: ["Still trashed"],
    });
    expect((await store.listTrash()).map((item) => item.id)).toContain("Still trashed");
  });

  it("keeps the last 1000 lines", async () => {
    const { dir } = await createTestServer();
    await mkdir(join(dir, ".gumply"), { recursive: true });
    const old = Array.from({ length: 1200 }, (_, index) =>
      JSON.stringify({ time: "t", id: `p${index}`, file: "f", trashId: "x", source: "api" }),
    ).join("\n");
    await writeFile(logPath(dir), `${old}\n`, "utf8");

    await appendDeleteLog(dir, { id: "newest", file: "f", trashId: "x", source: "api" });

    const lines = await readLines(dir);
    expect(lines).toHaveLength(DELETE_LOG_MAX_LINES);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ id: "newest" });
    // 1200 old + 1 new − 1000 kept = the oldest 201 are gone.
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: "p201" });
  });

  it("also trims the oldest lines by size", async () => {
    const { dir } = await createTestServer();
    await mkdir(join(dir, ".gumply"), { recursive: true });
    const big = "f".repeat(2048);
    const old = Array.from({ length: 200 }, (_, index) =>
      JSON.stringify({ time: "t", id: `p${index}`, file: big, trashId: "x", source: "api" }),
    ).join("\n");
    await writeFile(logPath(dir), `${old}\n`, "utf8");

    await appendDeleteLog(dir, { id: "newest", file: big, trashId: "x", source: "api" });

    const text = await readFile(logPath(dir), "utf8");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(DELETE_LOG_MAX_BYTES);
    const lines = text.trim().split("\n");
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ id: "newest" });
    expect(JSON.parse(lines[0]!).id).not.toBe("p0");
  });
});
