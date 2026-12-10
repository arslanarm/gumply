import { Buffer as NodeBuffer } from "node:buffer";
import { createHash as nodeHash, randomUUID } from "node:crypto";
import * as nodePath from "node:path";
import { describe, expect, it } from "vitest";
import { Buffer } from "../src/engine/shims/browser-buffer.js";
import { createHash } from "../src/engine/shims/crypto.js";
import * as shimPath from "../src/engine/shims/path.js";

/** The node shims must behave like Node for the paths and bytes the engine uses. */

describe("engine path shim", () => {
  const cases = [
    "/vault/Dir/../Note.md",
    "/vault/./a/b.md",
    "vault/relative/x.md",
    "/",
    ".",
    "a/b/../../c",
    "/vault//double//slash.md",
  ];

  it("normalizes like node:path.posix", () => {
    for (const input of cases) expect(shimPath.normalize(input)).toBe(nodePath.posix.normalize(input));
  });

  it("joins, resolves, dirnames, basenames and extensions like node:path.posix", () => {
    const joins: Array<[string, ...string[]]> = [
      ["/vault", "a.md"],
      ["/vault/Dir", "Sub", "a.md"],
      ["/vault", "", "a.md"],
    ];
    for (const [first, ...rest] of joins) expect(shimPath.join(first, ...rest)).toBe(nodePath.posix.join(first, ...rest));

    const resolves = [["/vault", "a.md"], ["/vault/Dir", "../a.md"], ["/vault", "/other/a.md"]];
    for (const inputs of resolves) expect(shimPath.resolve(...inputs)).toBe(nodePath.posix.resolve(...inputs));

    for (const input of ["/vault/Dir/Note.md", "/vault", "Note.md", "/vault/Dir/"]) {
      expect(shimPath.dirname(input)).toBe(nodePath.posix.dirname(input));
      expect(shimPath.basename(input)).toBe(nodePath.posix.basename(input));
      expect(shimPath.extname(input)).toBe(nodePath.posix.extname(input));
    }
  });

  it("computes a relative path like node:path.posix", () => {
    expect(shimPath.relative("/vault/a/b", "/vault/a/c/d.md")).toBe(nodePath.posix.relative("/vault/a/b", "/vault/a/c/d.md"));
    expect(shimPath.relative("/vault", "/vault/x.md")).toBe(nodePath.posix.relative("/vault", "/vault/x.md"));
  });
});

describe("engine Buffer shim", () => {
  it("encodes and decodes utf8, hex and base64 like Node", () => {
    const text = "Заметка — café ✓";
    expect(Buffer.from(text).toString("utf8")).toBe(NodeBuffer.from(text).toString("utf8"));
    expect(Buffer.from(text).toString("hex")).toBe(NodeBuffer.from(text).toString("hex"));
    expect(Buffer.from("deadbeef", "hex").toString("hex")).toBe("deadbeef");
    expect(Buffer.from("aGVsbG8=", "base64").toString("utf8")).toBe("hello");
  });

  it("concats, compares and subarrays like Node", () => {
    const a = Buffer.from("abc");
    const b = Buffer.from("def");
    expect(Buffer.concat([a, b]).toString()).toBe("abcdef");
    expect(Buffer.from("abc").equals(Buffer.from("abc"))).toBe(true);
    expect(a.subarray(1).toString()).toBe("bc");
  });
});

describe("engine crypto shim", () => {
  it("matches node:crypto SHA-256 at and around the padding boundaries", () => {
    for (const size of [0, 1, 55, 56, 57, 63, 64, 65, 1000]) {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 1) bytes[i] = (i * 31) & 0xff;
      const shim = createHash("sha256").update(bytes).digest("hex");
      const expected = nodeHash("sha256").update(bytes).digest("hex");
      expect(shim).toBe(expected);
    }
  });

  it("hashes a multi-chunk update the same as one chunk", () => {
    const chunked = createHash("sha256").update("hello ").update("world").digest("hex");
    expect(chunked).toBe(nodeHash("sha256").update("hello world").digest("hex"));
  });

  it("returns a v4-shaped UUID", () => {
    expect(randomUUID()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
