import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { applyDecision, type ApplyInput, type SyncVaultPort, type WriteRequest } from "../../../src/sync/engine/apply.js";
import { decide, type BaseVersion, type LocalVersion } from "../../../src/sync/engine/decide.js";
import type { FileKind, ManifestEntry } from "../../../src/sync/engine/types.js";
import { cleanConflictDevice, conflictCopyName, gumplyConflictCopyOf } from "../../../src/sync/engine/conflict-copy.js";

const enc = new TextEncoder();
const B = (text: string) => enc.encode(text);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const entry = (path: string, bytes: Uint8Array, kind: FileKind = "page", fileId = path): ManifestEntry => ({
  fileId,
  path,
  kind,
  hash: sha(bytes),
  size: bytes.length,
  blobId: "b",
  epoch: 1,
});

const local = (path: string, bytes: Uint8Array, kind: FileKind = "page"): LocalVersion => ({ path, kind, hash: sha(bytes) });

interface HistoryCall {
  path: string;
  history: string;
  client: string;
  before: string | null;
  after: string;
}

class FakeVault implements SyncVaultPort {
  files = new Map<string, Uint8Array>();
  history: HistoryCall[] = [];
  moves: Array<{ from: string; to: string; event: string }> = [];
  trashes: Array<{ from: string; to: string; fileId: string; source: string }> = [];
  removed: string[] = [];
  dirs = new Set<string>();
  copies: Array<{ path: string; bytes: Uint8Array }> = [];
  backups: Array<{ path: string; kind: FileKind; bytes: Uint8Array }> = [];

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  async writeFromFile(request: { path: string; sourcePath: string; kind: FileKind; history: string; client: string }): Promise<void> {
    const { readFile, rm } = await import("node:fs/promises");
    const bytes = new Uint8Array(await readFile(request.sourcePath));
    await rm(request.sourcePath, { force: true });
    await this.write({ path: request.path, bytes, kind: request.kind, history: request.history as WriteRequest["history"], client: request.client });
  }

  async write(request: WriteRequest): Promise<void> {
    const before = this.files.get(request.path);
    if (request.history !== "none") {
      this.history.push({
        path: request.path,
        history: request.history,
        client: request.client,
        before: before ? text(before) : null,
        after: text(request.bytes),
      });
    }
    this.files.set(request.path, request.bytes);
  }

  async move(from: string, to: string, event: "rename" | "move"): Promise<void> {
    this.moves.push({ from, to, event });
    const bytes = this.files.get(from);
    this.files.delete(from);
    if (bytes) this.files.set(to, bytes);
  }

  async trashWrite(request: { to: string; bytes: Uint8Array; fileId: string; client: string }): Promise<void> {
    this.files.set(request.to, request.bytes);
    this.trashes.push({ from: "", to: request.to, fileId: request.fileId, source: "sync" });
  }

  async trash(request: { from: string; to: string; fileId: string; source: string }): Promise<void> {
    this.trashes.push({ from: request.from, to: request.to, fileId: request.fileId, source: request.source });
    const bytes = this.files.get(request.from);
    this.files.delete(request.from);
    if (bytes) this.files.set(request.to, bytes);
  }

  async remove(path: string): Promise<void> {
    this.removed.push(path);
    this.files.delete(path);
  }

  async mkdir(path: string): Promise<void> {
    this.dirs.add(path);
  }

  async rmdir(path: string): Promise<void> {
    this.dirs.delete(path);
  }

  async writeConflictCopy(path: string, bytes: Uint8Array): Promise<void> {
    this.copies.push({ path, bytes });
    this.files.set(path, bytes);
  }

  async writeConflictBackup(path: string, kind: FileKind, bytes: Uint8Array): Promise<string> {
    this.backups.push({ path, kind, bytes });
    return `.gumply/conflicts/${path}`;
  }
}

function input(overrides: Partial<ApplyInput> & { fileId?: string } = {}): ApplyInput {
  return {
    fileId: overrides.fileId ?? "Projects/Plan.md",
    local: null,
    base: null,
    remote: null,
    remoteDeviceName: "Laptop",
    now: new Date("2026-12-08T04:30:05Z"),
    ...overrides,
  };
}

describe("apply: History and bytes", () => {
  it("fast-forwards a page: before-sync old bytes, then a sync version with the client", async () => {
    const vault = new FakeVault();
    const old = B("old\n");
    const next = B("remote\n");
    vault.files.set("Plan.md", old);
    const result = await applyDecision(
      vault,
      { action: "fast-forward", remote: entry("Plan.md", next) },
      input({ local: local("Plan.md", old), remoteBytes: next }),
    );
    expect(result).toEqual({ recordBase: true, wrote: "Plan.md" });
    expect(text(vault.files.get("Plan.md")!)).toBe("remote\n");
    expect(vault.history).toEqual([
      { path: "Plan.md", history: "sync-before", client: "Laptop", before: "old\n", after: "remote\n" },
    ]);
  });

  it("downloads a new page as a sync version with no before copy", async () => {
    const vault = new FakeVault();
    const bytes = B("new\n");
    await applyDecision(
      vault,
      { action: "download", remote: entry("New.md", bytes) },
      input({ fileId: "New.md", remoteBytes: bytes }),
    );
    expect(vault.history[0]).toMatchObject({ path: "New.md", history: "sync-new", before: null });
  });

  it("replaces file/ink/settings/obsidian without History", async () => {
    for (const kind of ["file", "ink", "settings", "obsidian"] as const) {
      const vault = new FakeVault();
      const old = B("old");
      const next = B("next");
      vault.files.set(`x.${kind}`, old);
      await applyDecision(
        vault,
        { action: "fast-forward", remote: entry(`x.${kind}`, next, kind) },
        input({ fileId: `x.${kind}`, local: local(`x.${kind}`, old, kind), remoteBytes: next }),
      );
      expect(vault.history).toEqual([]);
      expect(text(vault.files.get(`x.${kind}`)!)).toBe("next");
    }
  });

  it("uses reason merge for a successful merge and records the base", async () => {
    const vault = new FakeVault();
    const old = B("old\n");
    const remote = B("remote\n");
    const merged = B("merged\n");
    vault.files.set("Plan.md", old);
    const result = await applyDecision(
      vault,
      { action: "merge", remote: entry("Plan.md", remote) },
      input({ local: local("Plan.md", old), remoteBytes: remote, mergedBytes: merged }),
    );
    expect(result.recordBase).toBe(true);
    expect(vault.history[0]).toMatchObject({ history: "merge", before: "old\n", after: "merged\n" });
  });
});

describe("apply: conflict copies and backups", () => {
  it("names a conflict copy with UTC time, a cleaned device and the 120 cap; collisions get 2", () => {
    expect(conflictCopyName("Projects/Plan.md", "Laptop: (work)", new Date("2026-12-08T04:30:05Z"))).toBe(
      "Projects/Plan (Gumply sync conflict 2026-12-08 043005 Laptop work).md",
    );
    expect(conflictCopyName("Plan.md", "Laptop", new Date("2026-12-08T04:30:05Z"), ["Plan (Gumply sync conflict 2026-12-08 043005 Laptop).md"])).toBe(
      "Plan (Gumply sync conflict 2026-12-08 043005 Laptop) 2.md",
    );
    expect(cleanConflictDevice("x".repeat(60))).toHaveLength(40);
    const long = conflictCopyName(`${"a".repeat(200)}.md`, "A very long device name that is capped", new Date("2026-12-08T04:30:05Z"));
    expect(Array.from(long.slice(long.lastIndexOf("/") + 1)).length).toBeLessThanOrEqual(120);
  });

  it("recognises its own copies", () => {
    expect(gumplyConflictCopyOf("Plan (Gumply sync conflict 2026-12-08 043005 Laptop).md")).toEqual({
      originalName: "Plan.md",
      device: "Laptop",
      at: "2026-12-08T04:30:05",
    });
    expect(gumplyConflictCopyOf("Plan (Gumply sync conflict 2026-12-08 043005).md")).toMatchObject({ originalName: "Plan.md" });
    expect(gumplyConflictCopyOf("Plan.md")).toBeNull();
  });

  it("puts R in a conflict copy beside L and leaves L untouched", async () => {
    const vault = new FakeVault();
    const lBytes = B("local\n");
    const rBytes = B("remote\n");
    vault.files.set("Plan.md", lBytes);
    const result = await applyDecision(
      vault,
      { action: "conflict-copy", remote: entry("Plan.md", rBytes) },
      input({ local: local("Plan.md", lBytes), remoteBytes: rBytes }),
    );
    expect(result.conflictCopy).toBe("Plan (Gumply sync conflict 2026-12-08 043005 Laptop).md");
    expect(text(vault.copies[0]!.bytes)).toBe("remote\n");
    expect(text(vault.files.get("Plan.md")!)).toBe("local\n");
  });

  it("settings/obsidian/ink failure keeps L's exact bytes in .gumply/conflicts and takes R", async () => {
    for (const kind of ["settings", "obsidian", "ink"] as const) {
      const vault = new FakeVault();
      const path = kind === "settings" ? ".gumply/graph.json" : kind === "obsidian" ? ".obsidian/app.json" : ".gumply/ink/Plan.json";
      const lBytes = B("local");
      const rBytes = B("remote");
      vault.files.set(path, lBytes);
      const result = await applyDecision(
        vault,
        { action: "merge", remote: entry(path, rBytes, kind, "opaque-id") },
        input({ fileId: "opaque-id", local: local(path, lBytes, kind), remoteBytes: rBytes, localBytes: lBytes }),
      );
      expect(result.recordBase).toBe(true);
      expect(vault.backups[0]).toMatchObject({ path, kind });
      expect(result.backup).toBeTruthy();
      expect(text(vault.backups[0]!.bytes)).toBe("local");
      expect(text(vault.files.get(path)!)).toBe("remote");
    }
  });

  it("a failed page/board/base merge writes R as a conflict copy", async () => {
    const vault = new FakeVault();
    const lBytes = B("local\n");
    const rBytes = B("remote\n");
    vault.files.set("Plan.md", lBytes);
    const result = await applyDecision(
      vault,
      { action: "merge", remote: entry("Plan.md", rBytes) },
      input({ local: local("Plan.md", lBytes), remoteBytes: rBytes }),
    );
    expect(result.conflictCopy).toContain("Gumply sync conflict");
    expect(text(vault.files.get("Plan.md")!)).toBe("local\n");
  });
});

describe("apply: moves, Trash and notes", () => {
  it("a remote delete moves the local file under the deleting device's original path", async () => {
    const vault = new FakeVault();
    const bytes = B("page\n");
    vault.files.set("Renamed.md", bytes);
    const remote = entry(".trash/t1/Original.md", bytes);
    const result = await applyDecision(
      vault,
      { action: "apply-move", remote },
      input({ fileId: "Original", local: local("Renamed.md", bytes), remoteBytes: bytes }),
    );
    expect(result.trash).toBe(".trash/t1/Original.md");
    expect(vault.trashes[0]).toEqual({ from: "Renamed.md", to: ".trash/t1/Original.md", fileId: ".trash/t1/Original.md", source: "sync" });
    expect(text(vault.files.get(".trash/t1/Original.md")!)).toBe("page\n");
  });

  it("apply-delete removes this device's Trash copy; restore-remote writes R and returns the note", async () => {
    const vault = new FakeVault();
    const bytes = B("page\n");
    vault.files.set(".trash/t1/Plan.md", bytes);
    await applyDecision(
      vault,
      { action: "apply-delete", remote: null },
      input({ local: local(".trash/t1/Plan.md", bytes) }),
    );
    expect(vault.removed).toEqual([".trash/t1/Plan.md"]);

    const restore = await applyDecision(
      vault,
      { action: "restore-remote", remote: entry("Plan.md", bytes) },
      input({ local: null, remoteBytes: bytes }),
    );
    expect(restore.note).toEqual({ kind: "came-back", fileId: "Projects/Plan.md", path: "Plan.md", device: "Laptop" });
    expect(text(vault.files.get("Plan.md")!)).toBe("page\n");
  });

  it("keep-local-new-id leaves no note on the keeper", async () => {
    const vault = new FakeVault();
    const old = B("old\n");
    const edited = B("edited\n");
    const base: BaseVersion = { hash: sha(old), path: "Plan.md" };
    const unchanged = await applyDecision(
      vault,
      { action: "keep-local-new-id", local: local("Plan.md", old) },
      input({ local: local("Plan.md", old), base }),
    );
    expect(unchanged.note).toBeUndefined();
    const changed = await applyDecision(
      vault,
      { action: "keep-local-new-id", local: local("Plan.md", edited) },
      input({ local: local("Plan.md", edited), base }),
    );
    expect(changed.note).toBeUndefined();
  });
});

describe("apply: crash safety and no sync state", () => {
  it("a crash after the write, before the index, re-runs as a base record and writes nothing", async () => {
    const vault = new FakeVault();
    const old = B("old\n");
    const next = B("next\n");
    vault.files.set("Plan.md", old);
    const fastForward = decide({
      fileId: "Plan.md",
      base: { hash: sha(old), path: "Plan.md" },
      local: local("Plan.md", old),
      remote: entry("Plan.md", next),
    });
    expect(fastForward).toEqual([{ action: "fast-forward", remote: entry("Plan.md", next) }]);
    await applyDecision(vault, fastForward[0]!, input({ local: local("Plan.md", old), remoteBytes: next }));
    // Crash: the index was never told. Re-read the vault and decide again.
    const after = vault.files.get("Plan.md")!;
    const retry = decide({
      fileId: "Plan.md",
      base: { hash: sha(old), path: "Plan.md" },
      local: local("Plan.md", after),
      remote: entry("Plan.md", after),
    });
    expect(retry).toEqual([{ action: "record-base" }]);
    const historyBefore = vault.history.length;
    await applyDecision(vault, retry[0]!, input({ local: local("Plan.md", after) }));
    expect(vault.history).toHaveLength(historyBefore);
  });

  it("leaves no sync state in the tree", async () => {
    const vault = new FakeVault();
    const next = B("remote\n");
    await applyDecision(
      vault,
      { action: "fast-forward", remote: entry("Plan.md", next) },
      input({ local: local("Plan.md", B("old\n")), remoteBytes: next }),
    );
    expect([...vault.files.keys()]).toEqual(["Plan.md"]);
  });
});
