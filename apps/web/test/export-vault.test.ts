import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastExportAt, shouldShowExportReminder } from "../src/lib/export-reminder.js";
import { exportVault, shouldWarnUnstreamed } from "../src/lib/export-vault.js";
import { VaultStore } from "../../server/src/vault-store.js";

/**
 * B5-1/B5-2: the browser export produces the vault's files byte for byte, and
 * the unzipped tree opens in the desktop engine with the same pages, links and
 * (when asked) History. The reminder resets from the recorded export time.
 */

const DAY = 24 * 60 * 60 * 1000;

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const dirs: string[] = [];

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const FILES: Record<string, string> = {
  "A.md": "# A\n\nSee [[B]].\n",
  "B.md": "# B\n\nBack to [[A]].\n",
  ".trash/Old/20260101T000000000Z.md": "# Old\n",
  ".gumply/settings.json": '{"x":1}',
  ".gumply/history/A/20260101T000000000Z.md": "# A old\n",
};

function fakeFetch(): (url: string) => Promise<Response> {
  return async (url: string) => {
    const parsed = new URL(url, "http://app");
    if (parsed.pathname === "/api/export/manifest") {
      const files = Object.entries(FILES).map(([path, text]) => ({ path, size: encoder.encode(text).length }));
      return new Response(JSON.stringify({ files }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.pathname === "/api/export/file") {
      const path = parsed.searchParams.get("path") ?? "";
      const text = FILES[path];
      return text === undefined ? new Response(null, { status: 404 }) : new Response(encoder.encode(text), { status: 200 });
    }
    return new Response(null, { status: 404 });
  };
}

async function exportChunks(includeHistory: boolean, now = 10 * DAY): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const result = await exportVault({
    includeHistory,
    now,
    fetchImpl: fakeFetch() as unknown as (url: string, init?: RequestInit) => Promise<Response>,
    createWriter: async () => ({ write: async (chunk) => void chunks.push(chunk), close: async () => undefined }),
  });
  expect(result).toBe("exported");
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const zip = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    zip.set(chunk, at);
    at += chunk.length;
  }
  return zip;
}

async function writeTree(entries: Record<string, Uint8Array>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gumply-export-"));
  dirs.push(dir);
  for (const [path, data] of Object.entries(entries)) {
    const target = join(dir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }
  return dir;
}

describe("B5-1: the zip holds the vault's files byte for byte", () => {
  it("includes .trash and .gumply/settings, excludes history by default", async () => {
    const unzipped = unzipSync(await exportChunks(false));
    expect(Object.keys(unzipped).sort()).toEqual([".gumply/settings.json", ".trash/Old/20260101T000000000Z.md", "A.md", "B.md"]);
    for (const [path, text] of Object.entries(FILES)) {
      if (path.startsWith(".gumply/history/")) continue;
      expect(decoder.decode(unzipped[path]!)).toBe(text);
    }
    expect(Object.keys(unzipped).some((path) => path.startsWith(".gumply/history/"))).toBe(false);
  });

  it("includes .gumply/history when asked", async () => {
    const unzipped = unzipSync(await exportChunks(true));
    expect(decoder.decode(unzipped[".gumply/history/A/20260101T000000000Z.md"]!)).toBe("# A old\n");
  });
});

describe("B5-2: the exported tree opens in the desktop engine", () => {
  it("has the same pages, links and History", async () => {
    const dir = await writeTree(unzipSync(await exportChunks(true)));
    const store = new VaultStore(dir);
    await store.init();
    expect(store.list().map((page) => page.id).sort()).toEqual(["A", "B"]);
    expect(store.backlinks("B").map((link) => link.page.id)).toEqual(["A"]);
    const history = await store.listHistory("A");
    expect(history.items.map((item) => item.file)).toContain("20260101T000000000Z.md");
  });
});

describe("B5: the export resets the reminder", () => {
  it("records the export time, so the 7-day reminder is no longer due", async () => {
    const now = 20 * DAY;
    await exportChunks(false, now);
    expect(lastExportAt()).toBe(now);
    expect(shouldShowExportReminder({ now, firstSeen: now - 8 * DAY, lastExport: lastExportAt(), dismissedAt: null, synced: false })).toBe(false);
  });
});

describe("B5-3: bytes in flight stay near one file", () => {
  it("streams a 40 MB vault with at most one file in flight", async () => {
    const FILE = 1024 * 1024;
    const COUNT = 40;
    const files = Array.from({ length: COUNT }, (_, index) => ({ path: `f${index}.md`, size: FILE }));
    let fetched = 0;
    let written = 0;
    let peak = 0;
    const fetchImpl = async (url: string) => {
      const parsed = new URL(url, "http://app");
      if (parsed.pathname === "/api/export/manifest") return new Response(JSON.stringify({ files }), { status: 200 });
      fetched += FILE;
      peak = Math.max(peak, fetched - written);
      return new Response(new Uint8Array(FILE), { status: 200 });
    };
    let chunkBytes = 0;
    await exportVault({
      includeHistory: false,
      fetchImpl: fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>,
      createWriter: async () => ({
        write: async (chunk) => {
          chunkBytes += chunk.length;
          written = chunkBytes;
        },
        close: async () => undefined,
        // fflate emits header bytes too; the count bounds the payload in flight.
      }),
      now: 10 * DAY,
    });
    expect(chunkBytes).toBeGreaterThan(COUNT * FILE);
    expect(peak).toBeLessThanOrEqual(FILE + 64 * 1024);
  });

});

describe("B5: ZIP64 limits and abort on failure", () => {
  it("refuses more than 65,535 entries before starting", async () => {
    const files = Array.from({ length: 65_536 }, (_, index) => ({ path: `f${index}.md`, size: 1 }));
    const fetchImpl = async () => new Response(JSON.stringify({ files }), { status: 200 });
    await expect(exportVault({ includeHistory: false, fetchImpl: fetchImpl as never, now: 1 })).rejects.toMatchObject({ code: "zip64" });
  });

  it("refuses a total over 4 GiB", async () => {
    const files = [{ path: "big.bin", size: 0xffffffff + 1 }];
    const fetchImpl = async () => new Response(JSON.stringify({ files }), { status: 200 });
    await expect(exportVault({ includeHistory: false, fetchImpl: fetchImpl as never, now: 1 })).rejects.toMatchObject({ code: "zip64" });
  });

  it("aborts the writable when a file fetch fails mid-stream", async () => {
    const files = [{ path: "a.md", size: 1 }, { path: "b.md", size: 1 }];
    let calls = 0;
    const fetchImpl = async (url: string) => {
      const parsed = new URL(url, "http://app");
      if (parsed.pathname === "/api/export/manifest") return new Response(JSON.stringify({ files }), { status: 200 });
      calls += 1;
      return calls === 1 ? new Response(new TextEncoder().encode("a"), { status: 200 }) : new Response(null, { status: 500 });
    };
    const abort = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    await expect(
      exportVault({
        includeHistory: false,
        fetchImpl: fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>,
        createWriter: async () => ({ write: async () => undefined, close, abort }),
        now: 1,
      }),
    ).rejects.toThrow(/Export failed for b.md/);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });
});


describe("B5: the no-stream fallback warning", () => {
  it("warns only without a Service Worker and above 200 MB", () => {
    const MB = 1024 * 1024;
    expect(shouldWarnUnstreamed(201 * MB, false)).toBe(true);
    expect(shouldWarnUnstreamed(199 * MB, false)).toBe(false);
    expect(shouldWarnUnstreamed(500 * MB, true)).toBe(false);
  });

  it("calls onWarning in the Blob branch for a large vault", async () => {
    const MB = 1024 * 1024;
    const files = [{ path: "big.bin", size: 210 * MB }];
    const fetchImpl = async () => new Response(JSON.stringify({ files }), { status: 200 });
    const warnings: string[] = [];
    // In node there is no SW controller, so this takes the Blob branch.
    await exportVault({
      includeHistory: false,
      fetchImpl: fetchImpl as never,
      onWarning: (code) => warnings.push(code),
      download: () => undefined,
      now: 1,
    });
    expect(warnings).toEqual(["no-stream"]);
  });
});
