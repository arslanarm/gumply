import { describe, expect, it } from "vitest";
import { decide, decideSamePathNewFile } from "../../../src/sync/engine/decide.js";
import type { ManifestEntry } from "../../../src/sync/engine/types.js";

const remote = (hash: string, path = "A.md"): ManifestEntry => ({
  fileId: "f1",
  path,
  kind: "page",
  hash,
  size: 1,
  blobId: `b${hash}`,
  epoch: 1,
});
const local = (hash: string, path = "A.md") => ({ hash, path, kind: "page" as const });
const base = (hash: string, path = "A.md") => ({ hash, path });

describe("per-file decisions", () => {
  it("treats NFD and NFC spellings as the same path in the three path compares", () => {
    const nfd = "Cafe\u0301.md";
    const nfc = "Caf\u00e9.md";
    const hash = "a".repeat(64);
    expect(
      decide({ fileId: "f1", base: null, local: { hash, path: nfd, kind: "page" }, remote: remote(hash, nfc) }),
    ).toEqual([{ action: "record-base" }]);
    expect(
      decide({ fileId: "f1", base: base("b"), local: local(hash, nfd), remote: remote(hash, nfc) }),
    ).toEqual([{ action: "record-base" }]);
    expect(
      decide({ fileId: "f1", base: base("b", "Old.md"), local: local("b", nfd), remote: remote("b", nfc) }),
    ).toEqual([{ action: "record-base" }]);
  });

  it("after a Trash move, a remote remove gives apply-delete for the trash entry", () => {
    const hash = "a".repeat(64);
    const trash = ".trash/abc/Plan.md";
    expect(
      decide({
        fileId: "f1",
        base: { hash, path: trash },
        local: { hash, path: trash, kind: "page" },
        remote: null,
      }),
    ).toEqual([{ action: "apply-delete", remote: null }]);
  });

  it("covers the byte-change rows", () => {
    expect(decide({ fileId: "f1", base: base("b"), local: local("b"), remote: remote("b") })).toEqual([]);
    expect(decide({ fileId: "f1", base: base("b"), local: local("l"), remote: remote("b") })).toEqual([
      { action: "upload", base: "b" },
    ]);
    expect(decide({ fileId: "f1", base: base("b"), local: local("b"), remote: remote("r") })).toEqual([
      { action: "fast-forward", remote: remote("r") },
    ]);
    expect(decide({ fileId: "f1", base: base("b"), local: local("x"), remote: remote("x") })).toEqual([
      { action: "record-base" },
    ]);
    expect(decide({ fileId: "f1", base: base("b"), local: local("l"), remote: remote("r") })).toEqual([
      { action: "merge", remote: remote("r") },
    ]);
    expect(decide({ fileId: "f1", base: base("b"), local: local("l"), remote: remote("r"), longAbsent: true })).toEqual([
      { action: "conflict-copy", remote: remote("r") },
    ]);
  });

  it("handles the §7.3 failure outcomes for kind file and obsidian", () => {
    expect(
      decide({
        fileId: "f1",
        base: base("b"),
        local: { hash: "l", path: "A.md", kind: "file" },
        remote: { ...remote("r"), kind: "file" },
      }),
    ).toEqual([{ action: "conflict-copy", remote: { ...remote("r"), kind: "file" } }]);

    const obsidian = decide({
      fileId: "f1",
      base: base("b"),
      local: { hash: "l", path: "A.md", kind: "obsidian" },
      remote: { ...remote("r"), kind: "obsidian" },
    });
    expect(obsidian).toEqual([{ action: "remote-wins-keep-local", remote: { ...remote("r"), kind: "obsidian" } }]);
    expect(obsidian.some((decision) => decision.action === "conflict-copy")).toBe(false);
  });

  it("handles renames and deletes by path, not only bytes", () => {
    // Remote rename.
    expect(decide({ fileId: "f1", base: base("b"), local: local("b"), remote: remote("b", "B.md") })).toEqual([
      { action: "apply-move", remote: remote("b", "B.md") },
    ]);
    // Local rename.
    expect(decide({ fileId: "f1", base: base("b"), local: local("b", "B.md"), remote: remote("b") })).toEqual([
      { action: "upload-move", base: base("b"), path: "B.md" },
    ]);
    // Both renamed differently: the server's order wins.
    expect(decide({ fileId: "f1", base: base("b"), local: local("b", "L.md"), remote: remote("b", "R.md") })).toEqual([
      { action: "move-to-remote", remote: remote("b", "R.md") },
    ]);
  });

  it("treats a move into .trash as a delete", () => {
    const trashed = remote("b", ".trash/t1/A.md");
    // Remote delete, no local edit: apply the move (into trash).
    expect(decide({ fileId: "f1", base: base("b"), local: local("b"), remote: trashed })).toEqual([
      { action: "apply-move", remote: trashed },
    ]);
    // Remote delete, local edit: edit beats delete.
    expect(decide({ fileId: "f1", base: base("b"), local: local("l"), remote: trashed })).toEqual([
      { action: "keep-local-new-id", local: local("l") },
    ]);
    // Local delete into trash: upload the move.
    expect(decide({ fileId: "f1", base: base("b"), local: local("b", ".trash/t2/A.md"), remote: remote("b") })).toEqual([
      { action: "upload-move", base: base("b"), path: ".trash/t2/A.md" },
    ]);
    // Delete vs rename-only: the delete wins in both directions.
    expect(decide({ fileId: "f1", base: base("b"), local: local("b", "L.md"), remote: trashed })).toEqual([
      { action: "apply-move", remote: trashed },
    ]);
    expect(decide({ fileId: "f1", base: base("b"), local: local("b", ".trash/t3/A.md"), remote: remote("b", "R.md") })).toEqual([
      { action: "upload-move", base: base("b"), path: ".trash/t3/A.md" },
    ]);
  });

  it("combines an edit with a rename on the other side", () => {
    expect(decide({ fileId: "f1", base: base("b"), local: local("l"), remote: remote("b", "B.md") })).toEqual([
      { action: "upload", base: "b", path: "B.md" },
    ]);
  });

  it("distinguishes new files from edit beats delete", () => {
    // New local file, never synced: upload, no note.
    expect(decide({ fileId: "f1", base: null, local: local("l"), remote: null })).toEqual([
      { action: "upload", base: null },
    ]);
    // New remote file, never synced: download, no note.
    expect(decide({ fileId: "f1", base: null, local: null, remote: remote("r") })).toEqual([
      { action: "download", remote: remote("r") },
    ]);
    // A real edit beats delete still comes back from Trash.
    expect(decide({ fileId: "f1", base: base("b"), local: local("l"), remote: null })).toEqual([
      { action: "keep-local-new-id", local: local("l") },
    ]);
    // A local delete pending upload.
    expect(decide({ fileId: "f1", base: base("b"), local: null, remote: remote("b") })).toEqual([
      { action: "upload-delete", base: base("b") },
    ]);
    // A remote permanent remove keeps a live local copy (must 4).
    expect(decide({ fileId: "f1", base: base("b"), local: local("b", "Renamed.md"), remote: null })).toEqual([
      { action: "keep-local-new-id", local: local("b", "Renamed.md") },
    ]);
    // A remote edit beats a local delete.
    expect(decide({ fileId: "f1", base: base("b"), local: null, remote: remote("r") })).toEqual([
      { action: "restore-remote", remote: remote("r") },
    ]);
  });

  it("combines a remote edit with a local rename", () => {
    expect(decide({ fileId: "f1", base: base("b"), local: local("b", "L.md"), remote: remote("r") })).toEqual([
      { action: "fast-forward", remote: remote("r") },
      { action: "upload-move", base: { hash: "r", path: "A.md" }, path: "L.md" },
    ]);
  });

  it("keeps a local rename when both sides have the same new bytes, but not another case or a move to Trash", () => {
    const same = (path: string, theirs = "A.md") => decide({ fileId: "f1", base: base("b"), local: local("n", path), remote: remote("n", theirs) });
    expect(same("L.md")).toEqual([{ action: "record-base" }, { action: "upload-move", base: { hash: "n", path: "A.md" }, path: "L.md" }]);
    for (const path of ["a.md", ".trash/t/A.md"]) expect(same(path)).toEqual([{ action: "move-to-remote", remote: remote("n") }]);
    expect(same("L.md", "R.md")).toEqual([{ action: "move-to-remote", remote: remote("n", "R.md") }]);
  });

  it("a remote edit beats a local trash move", () => {
    expect(
      decide({ fileId: "f1", base: base("b"), local: local("b", ".trash/t/A.md"), remote: remote("r") }),
    ).toEqual([{ action: "restore-remote", remote: remote("r") }]);
  });

  it("handles a local delete with a remote edit or rename", () => {
    // Remote edit (and rename) beats the local delete.
    expect(decide({ fileId: "f1", base: base("b"), local: null, remote: remote("r", "B.md") })).toEqual([
      { action: "restore-remote", remote: remote("r", "B.md") },
    ]);
    // Rename only: the delete wins.
    expect(decide({ fileId: "f1", base: base("b"), local: null, remote: remote("b", "B.md") })).toEqual([
      { action: "upload-delete", base: base("b") },
    ]);
  });

  it("handles permanent deletes on both sides", () => {
    // R absent, L restored out of Trash: the live local copy survives.
    expect(
      decide({ fileId: "f1", base: base("b", ".trash/t/A.md"), local: local("b", "A.md"), remote: null }),
    ).toEqual([{ action: "keep-local-new-id", local: local("b", "A.md") }]);
    // R absent, L still in Trash and unedited: apply the permanent delete.
    expect(
      decide({ fileId: "f1", base: base("b", ".trash/t/A.md"), local: local("b", ".trash/t/A.md"), remote: null }),
    ).toEqual([{ action: "apply-delete", remote: null }]);
    // L absent + R absent: the id is already gone; nothing to remove.
    expect(
      decide({ fileId: "f1", base: base("b", ".trash/t/A.md"), local: null, remote: null }),
    ).toEqual([]);
    expect(
      decide({ fileId: "f1", base: base("b", ".trash/t/A.md"), local: null, remote: remote("b", ".trash/t/A.md") }),
    ).toEqual([{ action: "upload-remove", fileId: "f1" }]);
    // A remote restore (or edit) beats a local permanent delete.
    expect(
      decide({ fileId: "f1", base: base("b", ".trash/t/A.md"), local: null, remote: remote("b", "A.md") }),
    ).toEqual([{ action: "restore-remote", remote: remote("b", "A.md") }]);
    expect(
      decide({ fileId: "f1", base: base("b", ".trash/t/A.md"), local: null, remote: remote("r", ".trash/t/A.md") }),
    ).toEqual([{ action: "restore-remote", remote: remote("r", ".trash/t/A.md") }]);
  });

  it("decides same-path new file ids by hash", () => {
    expect(decideSamePathNewFile("x", "x")).toBe("adopt-remote-id");
    expect(decideSamePathNewFile("x", "y")).toBe("conflict-copy");
  });
});
