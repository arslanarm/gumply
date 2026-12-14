import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { importEntries, importZip, MAX_SYNC_BYTES, isReservedImportPath, resolveImportPath, safeImportPath, type VaultSink, type VaultWriter } from "../src/lib/import-archive.js";
import { streamZip, type ZipEntry } from "../src/lib/export-zip.js";

/**
 * B6: import rules (zip-slip, case clashes, too-large, quota abort) and an
 * export→import round trip, all through the streaming importer.
 */

class MemorySink implements VaultSink {
  readonly files = new Map<string, Uint8Array>();
  readonly tooLarge = new Set<string>();
  aborted = false;

  async open(path: string): Promise<VaultWriter> {
    const chunks: Uint8Array[] = [];
    return {
      write: async (chunk) => {
        chunks.push(chunk);
      },
      close: async () => {
        const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        const out = new Uint8Array(total);
        let at = 0;
        for (const chunk of chunks) {
          out.set(chunk, at);
          at += chunk.length;
        }
        this.files.set(path, out);
      },
    };
  }
  async markTooLarge(path: string): Promise<void> {
    this.tooLarge.add(path);
  }
  async abort(): Promise<void> {
    this.aborted = true;
    this.files.clear();
  }
}

async function* chunked(bytes: Uint8Array, size = 1024): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, Math.min(at + size, bytes.length));
}

function zipOf(files: Record<string, string>): Uint8Array {
  const zippable: Record<string, Uint8Array> = {};
  for (const [path, text] of Object.entries(files)) zippable[path] = new TextEncoder().encode(text);
  return zipSync(zippable);
}

const text = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);

describe("B6 path safety", () => {
  it("refuses absolute paths, drive letters and .. segments", () => {
    expect(safeImportPath("/etc/passwd")).toBeNull();
    expect(safeImportPath("C:/Windows/x")).toBeNull();
    expect(safeImportPath("../evil.md")).toBeNull();
    expect(safeImportPath("a/../../evil.md")).toBeNull();
    expect(safeImportPath("a/./b.md")).toBe("a/b.md");
    expect(safeImportPath("a\\b.md")).toBe("a/b.md");
  });

  it("refuses a zip entry that tries zip-slip, and aborts", async () => {
    const sink = new MemorySink();
    await expect(importZip(chunked(zipOf({ "../evil.md": "x" })), sink)).rejects.toThrow(/Unsafe path/);
    expect(sink.aborted).toBe(true);
  });
});

describe("B6-3 case clashes", () => {
  it("keeps both, the second as a conflict-copy name", async () => {
    const sink = new MemorySink();
    const result = await importZip(chunked(zipOf({ "Note.md": "one", "note.md": "two" })), sink);
    expect(result.files).toBe(2);
    expect(text(sink.files.get("Note.md"))).toBe("one");
    expect(text(sink.files.get("note (imported copy 2).md"))).toBe("two");
    expect(resolveImportPath("NOTE.md", new Set(["note.md"]))).toBe("NOTE (imported copy 2).md"); // same case-insensitive name
  });
});

describe("B6-1 export → import is byte-identical", () => {
  it("round-trips every entry", async () => {
    const entries: ZipEntry[] = [
      { path: "A.md", data: new TextEncoder().encode("# A\n\n[[B]]\n") },
      { path: "dir/B.md", data: new TextEncoder().encode("B\n") },
      { path: "attachments/pic.svg", data: new TextEncoder().encode("<svg/>") },
    ];
    const chunks: Uint8Array[] = [];
    await streamZip(entries, (chunk) => void chunks.push(chunk));
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const zip = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      zip.set(chunk, at);
      at += chunk.length;
    }

    const sink = new MemorySink();
    const result = await importZip(chunked(zip), sink);
    expect(result.files).toBe(3);
    for (const entry of entries) expect(sink.files.get(entry.path)).toEqual(entry.data);
  });

  it("keeps an Obsidian .obsidian/ folder as files (B6-2)", async () => {
    const sink = new MemorySink();
    await importZip(chunked(zipOf({ ".obsidian/app.json": "{}", ".obsidian/workspace.json": "{}", "Note.md": "n" })), sink);
    expect([...sink.files.keys()].sort()).toEqual([".obsidian/app.json", ".obsidian/workspace.json", "Note.md"]);
  });
});

describe("B6: folder import shares the rules", () => {
  it("keeps files, applies case clashes, refuses .. entries", async () => {
    const sink = new MemorySink();
    const enc = (value: string) => (async function* () {
      yield new TextEncoder().encode(value);
    })();
    const entries = async function* () {
      yield { path: "Notes/a.md", chunks: enc("a") };
      yield { path: "Notes/A.md", chunks: enc("A") };
    };
    const result = await importEntries(entries(), sink);
    expect(result.files).toBe(2);
    expect(text(sink.files.get("Notes/a.md"))).toBe("a");
    expect(text(sink.files.get("Notes/A (imported copy 2).md"))).toBe("A");

    const bad = async function* () {
      yield { path: "../escape.md", chunks: enc("x") };
    };
    const badSink = new MemorySink();
    await expect(importEntries(bad(), badSink)).rejects.toThrow(/Unsafe path/);
    expect(badSink.aborted).toBe(true);
  });
});

describe("B6: too large and quota", () => {
  it("imports a file over the sync cap but marks it too large", async () => {
    const sink = new MemorySink();
    const result = await importZip(chunked(zipOf({ "big.bin": "x".repeat(200) })), sink, { maxBytes: 10 });
    expect(sink.files.get("big.bin")!.length).toBe(200);
    expect(result.tooLarge).toEqual(["big.bin"]);
    expect(MAX_SYNC_BYTES).toBe(100 * 1024 * 1024);
  });

  it("aborts and removes what it wrote on a quota error (B6-4)", async () => {
    const sink = new MemorySink();
    const quotaSink: VaultSink = {
      open: async () => ({
        write: async () => {
          throw Object.assign(new Error("quota"), { name: "QuotaExceededError" });
        },
        close: async () => undefined,
      }),
      markTooLarge: (path) => sink.markTooLarge(path),
      abort: () => sink.abort(),
    };
    await expect(importZip(chunked(zipOf({ "A.md": "x" })), quotaSink)).rejects.toThrow(/quota/);
    expect(sink.aborted).toBe(true);
    expect(sink.files.size).toBe(0);
  });
});


describe("B6-5: memory stays bounded inside one large entry", () => {
  it("keeps pulled − written near a few chunks for an 8 MB entry", async () => {
    // #aj3cbx2s: 8 MB, not 50: the test's time is one timer turn per 64 KB written (800 of them for
    // 50 MB, about 0.9 s unloaded, far more on a loaded machine). An importer that doesn't drain the
    // entry it is reading queues all of it (pulled − written ≈ the whole 8 MB), still 4× the bound
    // below; one that does stays near the zip's headers at any size.
    const size = 8 * 1024 * 1024;
    const payload = new Uint8Array(size);
    for (let index = 0; index < size; index += 4096) payload[index] = index % 251;
    const zip = zipSync({ "big.bin": payload }, { level: 0 }); // stored: input ≈ output
    let pulled = 0;
    let written = 0;
    let peak = 0;
    const sink: VaultSink = {
      open: async () => ({
        write: async (chunk) => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          written += chunk.length;
          peak = Math.max(peak, pulled - written);
        },
        close: async () => undefined,
      }),
      markTooLarge: async () => undefined,
      abort: async () => undefined,
    };
    async function* source(): AsyncGenerator<Uint8Array> {
      for (let at = 0; at < zip.length; at += 64 * 1024) {
        const chunk = zip.subarray(at, Math.min(at + 64 * 1024, zip.length));
        pulled += chunk.length;
        yield chunk;
      }
    }
    await importZip(source(), sink);
    expect(written).toBe(size);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(2 * 1024 * 1024); // not the 8 MB entry
  });
});

describe("B6-5b: the deflate path is bounded too", () => {
  it("keeps pending decompressed bytes small for a level-6 entry", async () => {
    // #adrqrazd: 8 MB, not 20: the test's time is the CPU work of compressing and inflating the entry
    // (about 1 s for 20 MB, 5 s on a loaded machine). An importer that doesn't drain the entry it is
    // inflating queues all of it (peak = the whole 8 MB), still 4× the bound below; one that does
    // stays near 0.6 MB at any size.
    const size = 8 * 1024 * 1024;
    const payload = new Uint8Array(size);
    for (let index = 0; index < size; index += 1) payload[index] = (index * 31 + (index >> 8)) % 251;
    const zip = zipSync({ "big.bin": payload }); // default compression (level 6)
    let peak = 0;
    let written = 0;
    const sink: VaultSink = {
      open: async () => ({
        write: async (chunk) => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          written += chunk.length;
        },
        close: async () => undefined,
      }),
      markTooLarge: async () => undefined,
      abort: async () => undefined,
    };
    async function* source(): AsyncGenerator<Uint8Array> {
      // A smaller input chunk bounds the decompressed expansion per push.
      for (let at = 0; at < zip.length; at += 8 * 1024) yield zip.subarray(at, Math.min(at + 8 * 1024, zip.length));
    }
    await importZip(source(), sink, { onPending: (pending) => (peak = Math.max(peak, pending)) });
    expect(written).toBe(size);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});

describe("B6-6: .gumply-tmp entries are refused", () => {
  it("skips them and lists them in refused", async () => {
    expect(isReservedImportPath(".gumply-tmp/x.md")).toBe(true);
    expect(isReservedImportPath(".gumply-tmp")).toBe(true);
    expect(isReservedImportPath(".GUMPLY-TMP/x.md")).toBe(true); // case-insensitive
    expect(isReservedImportPath(".gumply/types.json")).toBe(false);
    const sink = new MemorySink();
    const result = await importZip(chunked(zipOf({ ".gumply-tmp/evil.md": "x", "A.md": "a" })), sink);
    expect([...sink.files.keys()]).toEqual(["A.md"]);
    expect(result.refused).toEqual([".gumply-tmp/evil.md"]);
  });
});
