import { describe, expect, it } from "vitest";
import { linkSummaryText, planLink } from "../../../src/sync/engine/link-plan.js";
import { emptyManifest, type Manifest, type ManifestEntry } from "../../../src/sync/engine/types.js";

const entry = (fileId: string, path: string, hash: string): ManifestEntry => ({
  fileId,
  path,
  kind: "page",
  hash,
  size: 1,
  blobId: "b".padEnd(44, "a"),
  epoch: 1,
});

function manifest(entries: ManifestEntry[]): Manifest {
  return { files: new Map(entries.map((item) => [item.fileId, item])), folders: new Set() };
}

const now = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));

describe("linking plan", () => {
  it("adopts equal hashes, downloads remote-only and uploads local-only", () => {
    const plan = planLink({
      local: new Map([
        ["same.md", "h1"],
        ["local.md", "h2"],
      ]),
      remote: manifest([entry("f1", "same.md", "h1"), entry("f2", "remote.md", "h3")]),
      deviceName: "Laptop",
      now,
    });
    expect(plan.actions).toEqual(
      expect.arrayContaining([
        { action: "adopt", path: "same.md", localPath: "same.md", fileId: "f1" },
        { action: "upload", path: "local.md", localPath: "local.md", localHash: "h2" },
        { action: "download", path: "remote.md", remote: entry("f2", "remote.md", "h3") },
      ]),
    );
    expect(plan.summary).toEqual({ same: 1, download: 1, upload: 1, differ: 0 });
    expect(linkSummaryText(plan.summary)).toBe(
      "Linking: 1 the same, 1 will download, 1 will upload, 0 differ (kept as copies).",
    );
  });

  it("leaves out a newer version's settings file: nothing to download or count (#ygwdqiwm)", () => {
    const plan = planLink({
      local: new Map(),
      remote: manifest([entry("f1", "page.md", "h1"), { ...entry("f2", ".gumply/future.json", "h2"), kind: "settings" }, { ...entry("f3", ".gumply/graph.json", "h3"), kind: "settings" }]),
      deviceName: "Laptop",
      now,
    });
    expect(plan.actions.map((action) => action.path).sort()).toEqual([".gumply/graph.json", "page.md"]);
    expect(plan.summary).toEqual({ same: 0, download: 2, upload: 0, differ: 0 });
  });

  it("matches NFD local names to NFC remote names with equal hashes", () => {
    const plan = planLink({
      local: new Map([["Cafe\u0301.md", "h1"]]),
      remote: manifest([entry("f1", "Caf\u00e9.md", "h1")]),
      deviceName: "Laptop",
      now,
    });
    expect(plan.actions).toEqual([{ action: "adopt", path: "Caf\u00e9.md", localPath: "Cafe\u0301.md", fileId: "f1" }]);
    expect(plan.summary.same).toBe(1);
  });

  it("copies Plan.md vs plan.md when the bytes differ, never overwriting", () => {
    const plan = planLink({
      local: new Map([["Plan.md", "local"]]),
      remote: manifest([entry("f1", "plan.md", "remote")]),
      deviceName: "Laptop",
      now,
    });
    expect(plan.actions).toEqual([
      {
        action: "conflict-copy",
        path: "plan.md",
        localPath: "Plan.md",
        remote: entry("f1", "plan.md", "remote"),
        copyPath: "plan (Gumply sync conflict 2026-01-02 030405 Laptop).md",
      },
    ]);
    expect(plan.summary).toEqual({ same: 0, download: 0, upload: 0, differ: 1 });
  });

  it("keeps both local files when two fold to one remote path", () => {
    const plan = planLink({
      local: new Map([
        ["Plan.md", "h1"],
        ["plan.md", "h2"],
      ]),
      remote: manifest([entry("f1", "plan.md", "h1")]),
      deviceName: "Laptop",
      now,
    });
    expect(plan.actions).toHaveLength(2);
    expect(plan.actions).toEqual(
      expect.arrayContaining([
        { action: "adopt", path: "plan.md", localPath: "Plan.md", fileId: "f1" },
        expect.objectContaining({
          action: "upload",
          path: expect.stringContaining("plan (Gumply sync conflict"),
          localPath: "plan.md",
          localHash: "h2",
        }),
      ]),
    );
    expect(plan.summary).toEqual({ same: 1, download: 0, upload: 1, differ: 0 });
  });

  it("downloads every remote entry when two share a fold key", () => {
    const first = entry("f1", "Plan.md", "h1");
    const second = entry("f2", "plan.md", "h2");
    const plan = planLink({
      local: new Map(),
      remote: manifest([first, second]),
      deviceName: "Laptop",
      now,
    });
    expect(plan.actions).toHaveLength(2);
    expect(plan.actions[0]).toEqual({ action: "download", path: "Plan.md", remote: first });
    expect(plan.actions[1]).toMatchObject({ action: "download", remote: second, path: expect.stringContaining("plan (Gumply sync conflict") });
  });

  it("plans empty-folder dir actions both ways", () => {
    const remote = manifest([]);
    remote.folders.add("remote-only");
    const plan = planLink({
      local: new Map(),
      remote,
      deviceName: "Laptop",
      now,
      localFolders: new Set(["local-only"]),
    });
    expect(plan.actions).toEqual(
      expect.arrayContaining([
        { action: "download-dir", path: "remote-only" },
        { action: "upload-dir", path: "local-only" },
      ]),
    );
  });

  it("keeps the observed NFD spelling in an upload's localPath", () => {
    const plan = planLink({
      local: new Map([["Café.md", "h1"]]),
      remote: manifest([]),
      deviceName: "Laptop",
      now,
    });
    expect(plan.actions).toEqual([
      { action: "upload", path: "Café.md", localPath: "Café.md", localHash: "h1" },
    ]);
  });

  it("links an empty folder with no copies", () => {
    const plan = planLink({ local: new Map(), remote: emptyManifest(), deviceName: "Laptop", now });
    expect(plan.actions).toEqual([]);
    expect(plan.summary).toEqual({ same: 0, download: 0, upload: 0, differ: 0 });
  });
});
