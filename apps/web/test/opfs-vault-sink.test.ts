import { afterEach, describe, expect, it, vi } from "vitest";
import { createOpfsVaultSink, deleteVaultStorage } from "../src/lib/opfs-vault-sink.js";

/** B6: abort closes open writables and reports a failed directory removal. */

class FakeWritable {
  aborted = false;
  closed = false;
  constructor(private readonly log: string[]) {}
  async write(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
    this.log.push("close");
  }
  async abort(): Promise<void> {
    this.aborted = true;
    this.log.push("abort");
  }
}

class FakeFile {
  constructor(private readonly writable: FakeWritable) {}
  async createWritable(): Promise<FakeWritable> {
    return this.writable;
  }
}

class FakeDir {
  readonly dirs = new Map<string, FakeDir>();
  readonly files = new Map<string, FakeFile>();
  removeCalls = 0;
  removeFailures = 0;
  constructor(
    readonly log: string[] = [],
    readonly writable = new FakeWritable(log),
  ) {}
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FakeDir> {
    let dir = this.dirs.get(name);
    if (!dir) {
      if (!options?.create) throw Object.assign(new Error("NotFound"), { name: "NotFoundError" });
      dir = new FakeDir(this.log);
      this.dirs.set(name, dir);
    }
    return dir;
  }
  async getFileHandle(name: string, options?: { create?: boolean }): Promise<FakeFile> {
    let file = this.files.get(name);
    if (!file) {
      if (!options?.create) throw Object.assign(new Error("NotFound"), { name: "NotFoundError" });
      file = new FakeFile(new FakeWritable(this.log));
      this.files.set(name, file);
    }
    return file;
  }
  async removeEntry(name: string): Promise<void> {
    this.removeCalls += 1;
    this.log.push("remove");
    if (this.removeFailures > 0) {
      this.removeFailures -= 1;
      throw Object.assign(new Error("busy"), { name: "InvalidStateError" });
    }
    this.dirs.delete(name);
    this.files.delete(name);
  }
}

const root = new FakeDir();
const vault = new FakeDir(root.log);
root.dirs.set("v1", vault);

function install(): void {
  root.removeCalls = 0;
  root.removeFailures = 0;
  root.log.length = 0;
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => root } });
}

afterEach(() => vi.unstubAllGlobals());

describe("B6: OPFS vault sink abort", () => {
  it("aborts open writables before removing the directory", async () => {
    install();
    const sink = await createOpfsVaultSink("v1");
    const writer = await sink.open("A.md");
    expect(writer).toBeDefined();
    await sink.abort();
    expect(root.log).toEqual(["abort", "remove"]);
    expect(root.removeCalls).toBe(1);
  });

  it("retries the removal once, then reports the failure", async () => {
    install();
    root.removeFailures = 2; // both attempts fail
    const sink = await createOpfsVaultSink("v1");
    await expect(sink.abort()).rejects.toThrow(/busy/);
    expect(root.removeCalls).toBe(2); // tried twice
  });

  it("refuses a writer that opens after abort started", async () => {
    install();
    const sink = await createOpfsVaultSink("v1");
    await sink.abort();
    await expect(sink.open("Late.md")).rejects.toThrow(/aborted/);
  });
});


describe("B3: deleting a vault removes its OPFS directory", () => {
  it("removes the directory and deletes the IndexedDB database", async () => {
    install();
    const deleteDatabase = vi.fn((_name: string) => {
      const request = { onsuccess: null as null | (() => void), onerror: null as null | (() => void), onblocked: null as null | (() => void) };
      queueMicrotask(() => request.onsuccess?.());
      return request;
    });
    vi.stubGlobal("indexedDB", { deleteDatabase });
    await deleteVaultStorage("v1");
    expect(root.removeCalls).toBe(1);
    expect(root.dirs.has("v1")).toBe(false);
    expect(deleteDatabase).toHaveBeenCalledWith("gumply-vault-v1");
    // A second delete ignores NotFound.
    await expect(deleteVaultStorage("v1")).resolves.toBeUndefined();
    vi.unstubAllGlobals();
  });
});
