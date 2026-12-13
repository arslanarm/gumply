import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAtomicWriter, setRenameRetryWait, writeAtomic } from "../src/temp-files";

/**
 * #q528r8s4: the server's one whole-file replace, Node's steps. Each step can fail; whichever does,
 * the old file stays exactly as it was and no temp is left beside it.
 */

const fault = vi.hoisted(() => ({
  at: null as null | "open" | "write" | "sync" | "rename" | "rename-locked" | "folder-open" | "folder-sync",
  code: "EIO",
  locked: 0,
  steps: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const fail = (step: string) => {
    throw Object.assign(new Error(`${fault.code}: ${step} failed (test)`), { code: fault.code });
  };
  const open: typeof actual.open = async (path, flags, mode) => {
    const folder = flags === "r";
    if (fault.at === (folder ? "folder-open" : "open")) fail("open");
    const handle = await actual.open(path, flags, mode);
    fault.steps.push(folder ? "open folder" : `open ${String(flags)}`);
    return new Proxy(handle, {
      get(target, key) {
        if (key === "writeFile") {
          return async (...args: Parameters<typeof handle.writeFile>) => {
            if (fault.at === "write") fail("write");
            fault.steps.push("write");
            return target.writeFile(...args);
          };
        }
        if (key === "sync") {
          return async () => {
            if (fault.at === (folder ? "folder-sync" : "sync")) fail("sync");
            fault.steps.push(folder ? "sync folder" : "sync");
            return target.sync();
          };
        }
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
  const rename: typeof actual.rename = async (from, to) => {
    if (fault.at === "rename") fail("rename");
    if (fault.at === "rename-locked" && fault.locked > 0) {
      fault.locked -= 1;
      fault.steps.push("rename refused");
      fail("rename");
    }
    fault.steps.push("rename");
    return actual.rename(from, to);
  };
  return { ...actual, open, rename, default: { ...actual, open, rename } };
});

let dir = "";
let file = "";
const waits: number[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-atomic-writer-"));
  file = join(dir, "Note.md");
  await writeFile(file, "old\n");
  Object.assign(fault, { at: null, code: "EIO", locked: 0, steps: [] });
  waits.length = 0;
  setRenameRetryWait(async (ms) => {
    waits.push(ms);
  });
});
afterEach(async () => {
  setRenameRetryWait(null);
  setAtomicWriter(null);
  await rm(dir, { recursive: true, force: true });
});

const leftovers = async () => (await readdir(dir)).filter((name) => name !== "Note.md");

describe("writeAtomic, Node's steps (#q528r8s4)", () => {
  it("writes and flushes a new temp, then renames it and flushes the folder, in that order", async () => {
    const seen: string[] = [];
    await writeAtomic(file, "new\n", {
      beforeRename: async (temp) => {
        seen.push(await readFile(temp, "utf8"));
        fault.steps.push("beforeRename");
      },
    });
    expect(fault.steps).toEqual(["open wx", "write", "sync", "beforeRename", "rename", "open folder", "sync folder"]);
    expect(seen).toEqual(["new\n"]);
    expect(await readFile(file, "utf8")).toBe("new\n");
    expect(await leftovers()).toEqual([]);
  });

  for (const at of ["open", "write", "sync", "rename"] as const) {
    it(`a failure at ${at} leaves the old file and no temp, and is thrown`, async () => {
      fault.at = at;
      await expect(writeAtomic(file, "new\n")).rejects.toMatchObject({ code: "EIO" });
      expect(await readFile(file, "utf8")).toBe("old\n");
      expect(await leftovers()).toEqual([]);
    });
  }

  it("a throw in beforeRename cancels the write: the old file and no temp", async () => {
    await expect(writeAtomic(file, "new\n", { beforeRename: async () => { throw new Error("no"); } })).rejects.toThrow("no");
    expect(await readFile(file, "utf8")).toBe("old\n");
    expect(await leftovers()).toEqual([]);
    expect(fault.steps).not.toContain("rename");
  });

  it("a rename Windows refuses for a moment is tried again, then the folder is flushed", async () => {
    fault.at = "rename-locked";
    fault.code = "EPERM";
    fault.locked = 2;
    await writeAtomic(file, "new\n");
    expect(waits).toEqual([100, 200]);
    expect(fault.steps.slice(-5)).toEqual(["rename refused", "rename refused", "rename", "open folder", "sync folder"]);
    expect(await readFile(file, "utf8")).toBe("new\n");
  });

  it("a rename refused every time gives up after five tries, with no temp left", async () => {
    fault.at = "rename-locked";
    fault.code = "EBUSY";
    fault.locked = 99;
    await expect(writeAtomic(file, "new\n")).rejects.toMatchObject({ code: "EBUSY" });
    expect(waits).toEqual([100, 200, 300, 500]);
    expect(await readFile(file, "utf8")).toBe("old\n");
    expect(await leftovers()).toEqual([]);
  });

  it("another rename failure isn't retried", async () => {
    fault.at = "rename";
    fault.code = "EXDEV";
    await expect(writeAtomic(file, "new\n")).rejects.toMatchObject({ code: "EXDEV" });
    expect(waits).toEqual([]);
  });

  for (const at of ["folder-open", "folder-sync"] as const) {
    it(`a folder that can't be flushed (${at}, EPERM as on Windows) isn't a failure: the rename is done`, async () => {
      fault.at = at;
      fault.code = "EPERM";
      await writeAtomic(file, "new\n");
      expect(await readFile(file, "utf8")).toBe("new\n");
    });
  }

  it("a real error flushing the folder is reported", async () => {
    fault.at = "folder-sync";
    fault.code = "EIO";
    await expect(writeAtomic(file, "new\n")).rejects.toMatchObject({ code: "EIO" });
  });

  it("a vault file keeps a plain write's permissions; a mode can be asked for", async () => {
    await writeAtomic(file, "new\n");
    const umask = process.umask();
    expect((await stat(file)).mode & 0o777).toBe(0o666 & ~umask);
    await writeAtomic(file, "newer\n", { mode: 0o600 });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("a host's own steps replace Node's (the browser engine sets memfs's)", async () => {
    const calls: string[] = [];
    setAtomicWriter({ write: async (target, data) => { calls.push(`${target}=${String(data)}`); } });
    await writeAtomic(file, "new\n");
    expect(calls).toEqual([`${file}=new\n`]);
    expect(await readFile(file, "utf8")).toBe("old\n");
  });
});
