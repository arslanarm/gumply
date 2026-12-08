import { describe, expect, it } from "vitest";
import { addsBlobs, buildCommit, splitCommitChanges } from "../../../src/sync/engine/commit.js";
import type { Change } from "../../../src/sync/engine/types.js";

const author = { account: "a", device: "d", deviceName: "laptop" };
const put = (fileId: string, blobId: string): Change => ({
  op: "put",
  fileId,
  path: `${fileId}.md`,
  kind: "page",
  hash: `h-${fileId}`,
  size: 1,
  blobId,
  epoch: 1,
  base: null,
});

describe("outgoing commits", () => {
  it("addsBlobs includes reused ids once, in order", () => {
    expect(addsBlobs([put("f1", "bA"), put("f2", "bA"), put("f3", "bB"), { op: "remove", fileId: "f4" }])).toEqual([
      "bA",
      "bB",
    ]);
  });

  it("builds a commit and validates seq/prev/time/changes", () => {
    const commit = buildCommit({
      seq: 2,
      prev: "hash1",
      author,
      at: "2026-12-08T00:00:00.000Z",
      intent: { kind: "edit" },
      changes: [put("f1", "bA")],
    });
    expect(commit.v).toBe(1);
    expect(commit.changes).toHaveLength(1);
    expect(() => buildCommit({ seq: 1, prev: "x", author, at: "2026-12-08T00:00:00.000Z", intent: { kind: "edit" }, changes: [put("f1", "bA")] })).toThrow(/bad_prev/);
    expect(() => buildCommit({ seq: 2, prev: null, author, at: "2026-12-08T00:00:00.000Z", intent: { kind: "edit" }, changes: [put("f1", "bA")] })).toThrow(/bad_prev/);
    expect(() => buildCommit({ seq: 2, prev: "x", author, at: "nope", intent: { kind: "edit" }, changes: [put("f1", "bA")] })).toThrow(/bad_time/);
    expect(() => buildCommit({ seq: 2, prev: "x", author, at: "2026-12-08T00:00:00.000Z", intent: { kind: "edit" }, changes: [] })).toThrow(/empty_commit/);
  });

  it("splits at file boundaries within the cap", () => {
    const changes = Array.from({ length: 20 }, (_, index) => put(`f${index}`, `b${index}`));
    const parts = splitCommitChanges(changes, 800);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.flatMap((part) => part.changes)).toHaveLength(changes.length);
    for (const part of parts) {
      expect(Buffer.byteLength(JSON.stringify(part.changes), "utf8") + 512).toBeLessThanOrEqual(800);
    }
    expect(() => splitCommitChanges([], 800)).toThrow(/empty_commit/);
  });
});
