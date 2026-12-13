import { describe, expect, it } from "vitest";
import { errorCode, logCode, logPlace } from "@gumply/sync-engine/log-place";

describe("a path in a round log line (#952e56mm)", () => {
  it("a note, a copy or a Trash entry is its kind and a short hash, never its name", () => {
    for (const [path, kind] of [
      ["Secret plan.md", "page"],
      ["Trips/Secret plan (Gumply sync conflict 2026-12-13 080657 Desktop).md", "page"],
      [".trash/0123abcd/Secret plan.md", "page"],
      ["Boards/Plan.canvas", "board"],
      ["photo.jpg", "file"],
      [".gumply/ink/Secret plan.json", "ink"],
    ] as const) {
      const place = logPlace(path);
      expect(place).toMatch(new RegExp(`^vault:${kind}#[0-9a-f]{8}$`));
      expect(place).not.toContain("Secret");
    }
  });

  it("Gumply's own files keep their names", () => {
    expect(logPlace(".gumply/vault.json")).toBe("vault:.gumply/vault.json");
    expect(logPlace(".gumply")).toBe("vault:.gumply");
  });

  it("one path gives one hash within a run, and two paths two", () => {
    expect(logPlace("A.md")).toBe(logPlace("A.md"));
    expect(logPlace("A.md")).not.toBe(logPlace("B.md"));
  });

  it("the hash is keyed: it isn't a plain hash of the path", async () => {
    const { createHash } = await import("node:crypto");
    const plain = createHash("sha256").update("A.md").digest("hex").slice(0, 8);
    expect(logPlace("A.md")).not.toBe(`vault:page#${plain}`);
  });
});

describe("an error in a round log line (#952e56mm)", () => {
  it("is its code, or its name, never its message", () => {
    const error = Object.assign(new Error("EIO: i/o error, open '/home/someone/Notes/Secret.md'"), { code: "EIO" });
    expect(errorCode(error)).toBe("EIO");
    expect(errorCode(new TypeError("Secret"))).toBe("TypeError");
    expect(errorCode(Object.assign(new Error("x"), { code: "a/b c" }))).toBe("Error");
    expect(errorCode("Secret")).toBe("Error");
    expect(errorCode(Object.assign(new Error("x"), { name: "/home/someone/Secret.md" }))).toBe("Error");
    expect(errorCode(null)).toBe("Error");
  });
});

describe("a code from elsewhere in a log line (#qh4q9byk)", () => {
  it("is kept only when it is a code", () => {
    expect(logCode("session_gone", "unknown")).toBe("session_gone");
    expect(logCode("open '/home/someone/Secret.md'", "unknown")).toBe("unknown");
    expect(logCode("x".repeat(41), "unknown")).toBe("unknown");
    expect(logCode(5, "internal")).toBe("internal");
    expect(logCode(undefined, "internal")).toBe("internal");
  });
});
