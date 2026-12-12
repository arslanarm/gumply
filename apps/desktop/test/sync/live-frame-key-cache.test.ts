import { describe, expect, it } from "vitest";
import { frameKeyCache } from "@gumply/sync-engine/live/vault-live";

// #ew4nn2je: the frame key was derived for every frame sent or read.
describe("frameKeyCache", () => {
  const key = (name: string) => ({ name }) as unknown as CryptoKey;

  it("derives each epoch's key once", async () => {
    const derived: string[] = [];
    const keyFor = frameKeyCache(async (vaultKey) => {
      derived.push(String((vaultKey as unknown as { tag: string }).tag));
      return key(`frame-${derived.length}`);
    });
    const v1 = { tag: "v1" } as never;
    const v2 = { tag: "v2" } as never;
    const first = await keyFor(1, v1);
    expect(await keyFor(1, v1)).toBe(first);
    expect(await keyFor(2, v2)).not.toBe(first);
    expect(derived).toEqual(["v1", "v2"]);
  });

  it("tries a failed derivation again", async () => {
    let calls = 0;
    const keyFor = frameKeyCache(async () => {
      calls += 1;
      if (calls === 1) throw new Error("not yet");
      return key("frame");
    });
    await expect(keyFor(1, {} as never)).rejects.toThrow("not yet");
    await Promise.resolve();
    expect(await keyFor(1, {} as never)).toEqual(key("frame"));
    expect(calls).toBe(2);
  });
});
