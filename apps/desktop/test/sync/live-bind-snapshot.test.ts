import { describe, expect, it } from "vitest";
import { snapshotDifferingJoiner, type BindSnapshotDeps } from "@gumply/sync-engine/live/live-bind-snapshot";

const BYTES = new TextEncoder().encode("local bytes");

function deps(overrides: Partial<BindSnapshotDeps> = {}): BindSnapshotDeps {
  return {
    bindingDir: "/appdata/binding",
    root: "/vault",
    path: "Note.md",
    fileId: "f1",
    loadIndexFile: async () => ({ rows: [{ fileId: "f1", localPath: "Note.md", path: "Note.md", kind: "page", scanHash: "aaa", base: "bbb" }] }),
    readBytes: async () => BYTES,
    deviceName: "Laptop",
    now: () => new Date("2026-12-10T17:00:00Z"),
    listTaken: async () => [],
    writeHistory: async () => undefined,
    writeCopy: async () => undefined,
    ...overrides,
  };
}

describe("L-W1: snapshot a differing joiner before binding", () => {
  it("writes History before-sync and a conflict copy when the local file differs", async () => {
    const seen: string[] = [];
    const copyPath = await snapshotDifferingJoiner(
      deps({
        writeHistory: async (bytes) => {
          expect(Array.from(bytes)).toEqual(Array.from(BYTES));
          seen.push("history");
        },
        writeCopy: async (_path, bytes) => {
          expect(Array.from(bytes)).toEqual(Array.from(BYTES));
          seen.push("copy");
        },
      }),
    );
    expect(copyPath).toBe("Note (Gumply sync conflict 2026-12-10 170000 Laptop).md");
    expect(seen).toEqual(["history", "copy"]);
  });

  it("does nothing when the local file is the manifest version", async () => {
    let wrote = false;
    const copyPath = await snapshotDifferingJoiner(
      deps({
        loadIndexFile: async () => ({ rows: [{ fileId: "f1", localPath: "Note.md", path: "Note.md", kind: "page", scanHash: "same", base: "same" }] }),
        writeHistory: async () => {
          wrote = true;
        },
        writeCopy: async () => {
          wrote = true;
        },
      }),
    );
    expect(copyPath).toBeNull();
    expect(wrote).toBe(false);
  });

  it("treats an unknown index row as differing (never loses bytes), and a missing file as nothing", async () => {
    const copyPath = await snapshotDifferingJoiner(deps({ loadIndexFile: async () => null }));
    expect(copyPath).toBe("Note (Gumply sync conflict 2026-12-10 170000 Laptop).md");
    const missing = await snapshotDifferingJoiner(deps({ readBytes: async () => null }));
    expect(missing).toBeNull();
  });
});

describe("L-E3b: the joiner's History and copy through the real store", () => {
  it("a differing joiner writes a real History before-sync version and copy", async () => {
    const { mkdtemp, mkdir, readFile, readdir, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { VaultStore } = await import("../../../server/src/vault-store.js");
    const { historyDir, readHistory } = await import("../../../server/src/history.js");
    const root = await mkdtemp(join(tmpdir(), "gumply-e3b-history-"));
    try {
      await mkdir(join(root, "vault"), { recursive: true });
      await writeFile(join(root, "vault", "Page.md"), "Local different bytes\n");
      const store = new VaultStore(join(root, "vault"));
      await store.init();
      const copyPath = await snapshotDifferingJoiner({
        bindingDir: join(root, "binding"),
        root: join(root, "vault"),
        path: "Page.md",
        fileId: "f1",
        deviceName: "Laptop",
        now: () => new Date("2026-12-10T17:00:00Z"),
        loadIndexFile: async () => ({ rows: [{ fileId: "f1", localPath: "Page.md", path: "Page.md", kind: "page", scanHash: "local", base: "manifest" }] }),
        readBytes: async (absolute) => new Uint8Array(await readFile(absolute)),
        listTaken: async (folder) => readdir(folder ? join(root, "vault", folder) : join(root, "vault")),
        writeHistory: (bytes) => store.syncWrite({ path: "Page.md", bytes, kind: "page", history: "sync-before", client: "Laptop" }),
        writeCopy: (path, bytes) => store.syncWriteConflictCopy(path, bytes),
        log: () => undefined,
      });
      expect(copyPath).not.toBeNull();
      expect(new TextDecoder().decode(new Uint8Array(await readFile(join(root, "vault", copyPath!))))).toBe("Local different bytes\n");
      const versions = await readHistory(historyDir(join(root, "vault"), "Page"));
      expect(versions.entries.some((entry) => entry.source === "sync" && entry.reason === "before-sync")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);
});

describe("L-E3b: two outside copies in the same second do not collide", () => {
  it("picks a distinct name because taken carries the extension", async () => {
    const taken: string[] = [];
    const paths: string[] = [];
    const call = () => snapshotDifferingJoiner(deps({
      now: () => new Date("2026-12-10T17:00:00Z"),
      listTaken: async () => [...taken],
      writeHistory: async () => undefined,
      writeCopy: async (path) => { paths.push(path); taken.push(path); },
    }));
    await call();
    await call();
    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
    expect(taken[0]).toMatch(/\.md$/);
  });
});