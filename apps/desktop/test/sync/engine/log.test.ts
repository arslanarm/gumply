import { describe, expect, it } from "vitest";
import { verifyCommit, verifyHead, verifySnapshot } from "../../../src/sync/engine/log.js";

const stored = { seq: 5, frameHash: "hash5" };

describe("log verification", () => {
  it("accepts a commit that extends the stored head", async () => {
    await expect(verifyCommit({ seq: 6, prev: "hash5", stored })).resolves.toBeUndefined();
  });

  it("refuses prev null after seq 1, a wrong prev, and a lower/equal seq", async () => {
    await expect(verifyCommit({ seq: 6, prev: null, stored })).rejects.toThrow(/log_fork/);
    await expect(verifyCommit({ seq: 6, prev: "wrong", stored })).rejects.toThrow(/log_fork/);
    await expect(verifyCommit({ seq: 5, prev: "hash5", stored })).rejects.toThrow(/log_fork/);
    await expect(verifyCommit({ seq: 4, prev: "hash4", stored })).rejects.toThrow(/log_fork/);
    await expect(verifyCommit({ seq: 1, prev: null, stored: null })).resolves.toBeUndefined();
  });

  it("refuses a head or snapshot below what was applied", () => {
    expect(() => verifyHead(4, stored)).toThrow(/log_fork/);
    expect(() => verifyHead(5, stored)).not.toThrow();
    expect(() => verifyHead(6, stored)).not.toThrow();
    expect(() => verifySnapshot(4, stored)).toThrow(/log_fork/);
    expect(() => verifySnapshot(5, stored)).not.toThrow();
    expect(() => verifySnapshot(5, stored, "other-log")).toThrow(/log_fork/);
    expect(() => verifySnapshot(5, stored, "hash5")).not.toThrow();
  });
});
