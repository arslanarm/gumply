import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BaseCache } from "@gumply/sync-engine/local-index";
import { manifestBaseFor } from "@gumply/sync-engine/live/live-map-base";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "gumply-livemap-base-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("L-E3b manifest base (Must 1)", () => {
  it("uses the manifest base, never the local file", async () => {
    const manifest = new TextEncoder().encode("BASE AS COMMITTED");
    const local = new TextEncoder().encode("LOCAL FILE WITH EDITS");
    const hash = await new BaseCache(join(dir, "base")).put("page", manifest);
    const base = await manifestBaseFor(dir, { fileId: "f", base: hash }, local);
    expect(base).not.toBeNull();
    expect(new TextDecoder().decode(base!)).toBe("BASE AS COMMITTED");
    expect(new TextDecoder().decode(base!)).not.toBe("LOCAL FILE WITH EDITS");
  });

  it("returns null when the row has no base", async () => {
    expect(await manifestBaseFor(dir, { fileId: "f" }, new Uint8Array([1]))).toBeNull();
  });
});
