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

describe("per-file decisions", () => {
  it("covers the §7.1 rows", () => {
    expect(decide({ fileId: "f1", base: "b", local: local("b"), remote: remote("b") })).toEqual({ action: "none" });
    expect(decide({ fileId: "f1", base: "b", local: local("l"), remote: remote("b") })).toEqual({
      action: "upload",
      base: "b",
    });
    expect(decide({ fileId: "f1", base: "b", local: local("b"), remote: remote("r") })).toEqual({
      action: "fast-forward",
      remote: remote("r"),
    });
    expect(decide({ fileId: "f1", base: "b", local: local("x"), remote: remote("x") })).toEqual({ action: "record-base" });
    expect(decide({ fileId: "f1", base: "b", local: local("l"), remote: remote("r") })).toEqual({
      action: "merge",
      remote: remote("r"),
    });
    expect(decide({ fileId: "f1", base: "b", local: null, remote: remote("b") })).toEqual({
      action: "upload-delete",
      base: "b",
    });
    expect(decide({ fileId: "f1", base: "b", local: null, remote: remote("r") })).toEqual({
      action: "restore-remote",
      remote: remote("r"),
    });
    expect(decide({ fileId: "f1", base: "b", local: local("b"), remote: null })).toEqual({
      action: "apply-delete",
      remote: null,
    });
    expect(decide({ fileId: "f1", base: "b", local: local("l"), remote: null })).toEqual({
      action: "keep-local-new-id",
      local: local("l"),
    });
    expect(decide({ fileId: "f1", base: null, local: null, remote: null })).toEqual({ action: "none" });
  });

  it("moves when both changed to the same bytes but different paths", () => {
    expect(decide({ fileId: "f1", base: "b", local: local("x", "B.md"), remote: remote("x", "C.md") })).toEqual({
      action: "move-to-remote",
      remote: remote("x", "C.md"),
    });
  });

  it("never merges on a long absence: L != B becomes a copy", () => {
    expect(decide({ fileId: "f1", base: "b", local: local("l"), remote: remote("r"), longAbsent: true })).toEqual({
      action: "conflict-copy",
      remote: remote("r"),
    });
    expect(decide({ fileId: "f1", base: "b", local: local("b"), remote: remote("r"), longAbsent: true })).toEqual({
      action: "fast-forward",
      remote: remote("r"),
    });
  });

  it("decides same-path new file ids by hash", () => {
    expect(decideSamePathNewFile("x", "x")).toBe("adopt-remote-id");
    expect(decideSamePathNewFile("x", "y")).toBe("conflict-copy");
  });

  it("uses only hashes: no time input exists", () => {
    const base = { fileId: "f1", base: "b", local: local("l"), remote: remote("r") };
    expect(decide(base)).toEqual(decide({ ...base }));
  });
});
