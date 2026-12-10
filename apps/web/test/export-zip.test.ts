import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { isExportablePath, streamZip, type ZipEntry } from "../src/lib/export-zip.js";

/** B5: the streaming zip is byte-exact and the history filter is right. */

async function collect(entries: ZipEntry[]): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  await streamZip(entries, (chunk) => {
    chunks.push(chunk);
  });
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

describe("B5: streamZip", () => {
  it("zips entries byte for byte, including empty files", async () => {
    const entries: ZipEntry[] = [
      { path: "A.md", data: new TextEncoder().encode("# A\n\n[[B]]\n") },
      { path: "dir/B.md", data: new TextEncoder().encode("B body") },
      { path: "empty.md", data: new Uint8Array() },
    ];
    const unzipped = unzipSync(await collect(entries));
    expect(Object.keys(unzipped).sort()).toEqual(["A.md", "dir/B.md", "empty.md"]);
    expect(new TextDecoder().decode(unzipped["A.md"]!)).toBe("# A\n\n[[B]]\n");
    expect(new TextDecoder().decode(unzipped["dir/B.md"]!)).toBe("B body");
    expect(unzipped["empty.md"]!.length).toBe(0);
  });

  it("awaits the sink between files (backpressure)", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const chunks: Uint8Array[] = [];
    await streamZip(
      [
        { path: "a", data: new TextEncoder().encode("a") },
        { path: "b", data: new TextEncoder().encode("b") },
      ],
      async (chunk) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        chunks.push(chunk);
        inFlight -= 1;
      },
    );
    expect(maxInFlight).toBe(1);
    expect(chunks.length).toBeGreaterThan(0);
  });
});

describe("B5: history filter", () => {
  it("keeps .trash and everything else; drops .gumply/history unless asked", () => {
    expect(isExportablePath(".trash/A.md/1.md", false)).toBe(true);
    expect(isExportablePath(".gumply/settings.json", false)).toBe(true);
    expect(isExportablePath(".gumply/history/A/20260101T000000000Z.md", false)).toBe(false);
    expect(isExportablePath(".gumply/history/A/20260101T000000000Z.md", true)).toBe(true);
  });
});
