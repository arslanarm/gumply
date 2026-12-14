import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GalleryFiles } from "../src/gallery-files";
import { PropertyTypesStore } from "../src/properties";
import { VaultStore } from "../src/vault-store";
import { cleanupVaults, createTestServer, getJson, jsonRequest } from "./helpers";

/**
 * #q528r8s4: each server site that replaces a whole file goes through `writeAtomic`, one test per
 * site: the file is replaced by a rename from a temp that was opened new (`wx`) and flushed, and the
 * folder is flushed after the rename. A site written by hand (writeFile + rename) has neither.
 */

const seen = vi.hoisted(() => ({
  temps: new Map<string, { wx: boolean; synced: boolean }>(),
  /** Each rename, in order: its target and whether its temp was a flushed `wx` one. */
  renames: [] as Array<{ to: string; safe: boolean; at: number }>,
  folderSyncs: [] as Array<{ dir: string; at: number }>,
  clock: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open: typeof actual.open = async (path, flags, mode) => {
    const handle = await actual.open(path, flags, mode);
    const key = String(path);
    if (flags === "wx") seen.temps.set(key, { wx: true, synced: false });
    return new Proxy(handle, {
      get(target, name) {
        if (name === "sync") {
          return async () => {
            await target.sync();
            const temp = seen.temps.get(key);
            if (temp) temp.synced = true;
            else if (flags === "r") seen.folderSyncs.push({ dir: resolve(key), at: ++seen.clock });
          };
        }
        const value = Reflect.get(target, name) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
  const rename: typeof actual.rename = async (from, to) => {
    await actual.rename(from, to);
    const temp = seen.temps.get(String(from));
    seen.renames.push({ to: resolve(String(to)), safe: Boolean(temp?.wx && temp.synced), at: ++seen.clock });
  };
  return { ...actual, open, rename, default: { ...actual, open, rename } };
});

afterEach(async () => {
  await cleanupVaults();
  seen.temps.clear();
  seen.renames.length = 0;
  seen.folderSyncs.length = 0;
});

/** The last replace of `file` came from a flushed new temp, and its folder was flushed after it. */
function replacedSafely(file: string): void {
  const target = resolve(file);
  const last = seen.renames.filter((rename) => rename.to === target).at(-1);
  expect(last, `no rename onto ${file}`).toBeDefined();
  expect(last!.safe, "the temp was a flushed wx one").toBe(true);
  expect(seen.folderSyncs.some((sync) => sync.dir === dirname(target) && sync.at > last!.at), "the folder was flushed after").toBe(true);
}

const BASE = 'gumply:\n  rows: People\nfilters:\n  and:\n    - file.folder == "People"\nviews:\n  - type: table\n    name: Table\n    order:\n      - file.name\n      - role\n';

describe("every whole-file replace on the server goes through writeAtomic (#q528r8s4, one test per site)", () => {
  it("a page save", async () => {
    const { store, dir } = await createTestServer();
    await writeFile(join(dir, "Note.md"), "Old text.\n", "utf8");
    await store.rescan();
    await store.update("Note", { content: "New text.\n", expectedUpdated: store.get("Note").updated });
    replacedSafely(join(dir, "Note.md"));
  });

  it("a board save", async () => {
    const { store, dir } = await createTestServer();
    await writeFile(join(dir, "Map.canvas"), '{"nodes":[],"edges":[]}\n', "utf8");
    await store.rescan();
    const loaded = store.getBoard("Map.canvas");
    await store.updateBoard("Map.canvas", {
      board: { ...loaded.board, nodes: [{ id: "a", type: "text", text: "Hi", x: 0, y: 0, width: 100, height: 40 }] } as never,
      expectedUpdated: loaded.meta.updated,
    });
    replacedSafely(join(dir, "Map.canvas"));
  });

  it("a base save", async () => {
    const { app, dir } = await createTestServer();
    const created = (await (await jsonRequest(app, "POST", "/api/bases", { title: "Tasks", source: { folder: "" } })).json()) as { meta: { id: string } };
    const id = encodeURIComponent(created.meta.id);
    const doc = await getJson<{ config: { views: Array<Record<string, unknown>> }; meta: { updated: string } }>(app, `/api/bases/${id}`);
    doc.config.views[0]!.sort = [{ property: "file.name", direction: "DESC" }];
    expect((await jsonRequest(app, "PUT", `/api/bases/${id}`, { config: doc.config, expectedUpdated: doc.meta.updated })).status).toBe(200);
    replacedSafely(join(dir, "Tasks.base"));
  });

  it("a sync write", async () => {
    const { store, dir } = await createTestServer();
    await store.syncWrite({ path: "Synced.md", bytes: new TextEncoder().encode("From the other device.\n"), kind: "page", history: "sync-new", client: "test" });
    replacedSafely(join(dir, "Synced.md"));
  });

  it("a History restore", async () => {
    const { store, dir } = await createTestServer();
    await writeFile(join(dir, "Note.md"), "First.\n", "utf8");
    await store.rescan();
    await store.update("Note", { content: "Second.\n", expectedUpdated: store.get("Note").updated });
    const history = await store.listHistory("Note");
    const first = history.items.find((item) => item.sha256 !== history.current.sha256)!;
    seen.renames.length = 0;
    await store.restoreVersion("Note", first.file, { expectedUpdated: store.get("Note").updated });
    expect(await readFile(join(dir, "Note.md"), "utf8")).toContain("First.");
    replacedSafely(join(dir, "Note.md"));
  });

  it("a table undo putting a row's bytes back", async () => {
    const { dir } = await createTestServer();
    await mkdir(join(dir, "People"), { recursive: true });
    await writeFile(join(dir, "People.base"), BASE, "utf8");
    await writeFile(join(dir, "People/Ann.md"), "---\nrole: Cook\n---\nAnn\n", "utf8");
    const store = new VaultStore(dir);
    await store.init();
    const done = await store.changeOwnedRowsProperty("People.base", { remove: "role" });
    seen.renames.length = 0;
    const undo = await store.undoDatabaseChange("People.base", { files: done.files.map((file) => ({ id: file.id, from: file.after, to: file.before })) });
    expect(undo.refused).toEqual([]);
    expect(await readFile(join(dir, "People/Ann.md"), "utf8")).toBe("---\nrole: Cook\n---\nAnn\n");
    replacedSafely(join(dir, "People/Ann.md"));
  });

  it("property types: adding the missing ones", async () => {
    const { dir } = await createTestServer();
    const types = new PropertyTypesStore(dir);
    expect(await types.addMissing({ due: "date" })).toEqual(["due"]);
    replacedSafely(join(dir, ".gumply", "types.json"));
  });

  it("property types: setting one", async () => {
    const { dir } = await createTestServer();
    const types = new PropertyTypesStore(dir);
    await types.set("due", "date");
    replacedSafely(join(dir, ".gumply", "types.json"));
  });

  it("the gallery's header cache", async () => {
    const { dir } = await createTestServer();
    const state = await mkdtemp(join(tmpdir(), "gumply-gallery-state-"));
    try {
      // A 1×1 PNG: signature, then IHDR's width and height.
      const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
      await writeFile(join(dir, "dot.png"), png);
      const gallery = new GalleryFiles(dir, state);
      await gallery.metadata(["dot.png"]);
      replacedSafely(gallery.stateFile);
      expect((await readdir(dirname(gallery.stateFile))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      await rm(state, { recursive: true, force: true });
    }
  });

  it("no temp-then-rename is written by hand anywhere else in the server (source guard)", () => {
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (path.endsWith(".ts") && entry.name !== "temp-files.ts") {
          readFileSync(path, "utf8").split("\n").forEach((line, index) => {
            if (/tempPathBeside\(|\.tmp`/.test(line)) offenders.push(`${relative(src, path)}:${index + 1}`);
          });
        }
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});
