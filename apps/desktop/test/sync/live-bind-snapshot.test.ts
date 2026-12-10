import { describe, expect, it } from "vitest";
import { snapshotDifferingJoiner, type BindSnapshotDeps } from "../../src/sync/live-bind-snapshot.js";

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
