import { describe, expect, it } from "vitest";
import { applyCommit, decodeSnapshot, encodeSnapshot, foldCommits, manifestFromSnapshot, snapshotOf } from "../../../src/sync/engine/manifest.js";
import { emptyManifest, type CommitPlaintext, type ManifestEntry } from "../../../src/sync/engine/types.js";

const author = { account: "a", device: "d", deviceName: "laptop" };
const at = "2026-12-08T00:00:00.000Z";

function put(fileId: string, path: string, hash: string, blobId = `b${fileId}`): CommitPlaintext["changes"][number] {
  return { op: "put", fileId, path, kind: "page", hash, size: 10, blobId, epoch: 1, base: null };
}

function commit(seq: number, prev: string | null, changes: CommitPlaintext["changes"]): CommitPlaintext {
  return { v: 1, prev, author, at, intent: { kind: "edit" }, changes };
}

const entry = (fileId: string, path: string, hash: string): ManifestEntry => ({
  fileId,
  path,
  kind: "page",
  hash,
  size: 10,
  blobId: `b${fileId}`,
  epoch: 1,
});

describe("manifest fold", () => {
  it("applies put, move, remove, dir and rmdir", () => {
    let manifest = emptyManifest();
    manifest = applyCommit(manifest, commit(1, null, [put("f1", "A.md", "h1"), put("f2", "B.md", "h2")]));
    expect(manifest.files.get("f1")?.path).toBe("A.md");
    manifest = applyCommit(manifest, commit(2, "p1", [{ op: "move", fileId: "f1", path: "Folder/A.md" }]));
    expect(manifest.files.get("f1")?.path).toBe("Folder/A.md");
    manifest = applyCommit(manifest, commit(3, "p2", [{ op: "dir", path: "Empty" }]));
    expect(manifest.folders.has("Empty")).toBe(true);
    manifest = applyCommit(manifest, commit(4, "p3", [{ op: "rmdir", path: "Empty" }]));
    expect(manifest.folders.size).toBe(0);
    manifest = applyCommit(manifest, commit(5, "p4", [{ op: "remove", fileId: "f2" }]));
    expect(manifest.files.has("f2")).toBe(false);
    expect(manifest.files.size).toBe(1);
  });

  it("normalises paths to NFC and rejects path escapes", () => {
    const manifest = applyCommit(emptyManifest(), commit(1, null, [put("f1", "Cafe\u0301.md", "h1")]));
    expect(manifest.files.get("f1")?.path).toBe("Café.md");
    expect(() => applyCommit(emptyManifest(), commit(1, null, [put("f1", "../x.md", "h1")]))).toThrow(/bad_path/);
  });

  it("a snapshot fold equals the commit fold", () => {
    const c1 = commit(1, null, [put("f1", "A.md", "h1"), put("f2", "B.md", "h2")]);
    let folded = foldCommits(emptyManifest(), [c1]);
    const c2 = commit(2, "p1", [{ op: "move", fileId: "f2", path: "C.md" }]);
    const c3 = commit(3, "p2", [put("f3", "D.md", "h3")]);
    folded = foldCommits(folded, [c2, c3]);
    // A snapshot after c1, then the tail c2+c3, must equal the full fold.
    const snapshot = snapshotOf(foldCommits(emptyManifest(), [c1]), 1, null);
    const decoded = decodeSnapshot(encodeSnapshot(snapshot));
    expect(decoded.seq).toBe(1);
    const fromSnapshotTail = foldCommits(manifestFromSnapshot(decoded), [c2, c3]);
    expect([...fromSnapshotTail.files.keys()].sort()).toEqual([...folded.files.keys()].sort());
    expect(fromSnapshotTail.files.get("f2")?.path).toBe("C.md");
    expect(fromSnapshotTail.files.get("f3")?.hash).toBe("h3");
    expect(snapshotOf(emptyManifest(), 1, null).files).toEqual([]);
  });

  it("rejects an unknown file on move, treats remove as idempotent, and rejects a bad snapshot", () => {
    expect(() => applyCommit(emptyManifest(), commit(1, null, [{ op: "move", fileId: "nope", path: "x.md" }]))).toThrow(
      /unknown_file/,
    );
    expect(applyCommit(emptyManifest(), commit(1, null, [{ op: "remove", fileId: "already-gone" }])).files.size).toBe(0);
    expect(() => decodeSnapshot(new TextEncoder().encode("not deflate"))).toThrow(/bad_snapshot/);
    const bad = encodeSnapshot({ v: 1, seq: 1, prev: null, files: [entry("f1", "A.md", "h1")], folders: [] });
    const tampered = bad.slice();
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    expect(() => decodeSnapshot(tampered)).toThrow(/bad_snapshot/);
  });
});
