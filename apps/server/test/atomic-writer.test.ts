import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeAtomicWriteMatrix } from "../../../test-support/atomic-write-matrix";
import { isGumplyTempName, setAtomicWriter, setRenameRetryWait, writeAtomic } from "../src/temp-files";

/**
 * #q528r8s4: the server's one whole-file replace, Node's steps. Each step can fail; whichever does,
 * the old file stays exactly as it was and no temp is left beside it.
 */

const fault = vi.hoisted(() => ({
  at: null as null | "open" | "write" | "sync" | "rename" | "rename-locked" | "folder-open" | "folder-sync" | "link",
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
  const link: typeof actual.link = async (from, to) => {
    if (fault.at === "link") fail("link");
    return actual.link(from, to);
  };
  return { ...actual, open, rename, link, default: { ...actual, open, rename, link } };
});

let dir = "";
let file = "";
const matrixDirs: string[] = [];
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
  for (const made of matrixDirs.splice(0)) await rm(made, { recursive: true, force: true });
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

  it("a rename Windows refuses for a moment is tried again, then the folder is flushed", async () => {
    fault.at = "rename-locked";
    fault.code = "EPERM";
    fault.locked = 2;
    await writeAtomic(file, "new\n");
    expect(waits).toEqual([100, 200]);
    expect(fault.steps.slice(-5)).toEqual(["rename refused", "rename refused", "rename", "open folder", "sync folder"]);
    expect(await readFile(file, "utf8")).toBe("new\n");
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

  it("a new file gets a plain write's permissions; a replaced one keeps its own, exactly", async () => {
    const fresh = join(dir, "New.md");
    await writeAtomic(fresh, "new\n");
    expect((await stat(fresh)).mode & 0o777).toBe(0o666 & ~process.umask());
    await chmod(file, 0o640);
    await writeAtomic(file, "new\n");
    expect((await stat(file)).mode & 0o777).toBe(0o640);
    // Past the umask too: a file the person made group-writable stays so.
    await chmod(file, 0o666);
    await writeAtomic(file, "newer\n");
    expect((await stat(file)).mode & 0o777).toBe(0o666);
  });

  it("exclusive create fails EEXIST and leaves the existing file untouched (#9gq4f5u7)", async () => {
    const fresh = join(dir, "Fresh.md");
    await writeAtomic(fresh, "mine\n", { exclusive: true });
    expect(await readFile(fresh, "utf8")).toBe("mine\n");
    await expect(writeAtomic(fresh, "other\n", { exclusive: true })).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(fresh, "utf8")).toBe("mine\n");
    expect((await readdir(dir)).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("exclusive create falls back to copyFile with COPYFILE_EXCL when hard links are unsupported (#9gq4f5u7)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (const code of ["EPERM", "ENOTSUP", "EXDEV"]) {
        fault.at = "link";
        fault.code = code;
        const fresh = join(dir, `Fresh-${code}.md`);
        await writeAtomic(fresh, "mine\n", { exclusive: true });
        expect(await readFile(fresh, "utf8")).toBe("mine\n");
        expect(warn.mock.calls.some((args) => String(args[0]).includes(`atomic_exclusive_link_fallback:${code}`))).toBe(true);
        await writeFile(fresh, "existing\n");
        await expect(writeAtomic(fresh, "other\n", { exclusive: true })).rejects.toMatchObject({ code: "EEXIST" });
        expect(await readFile(fresh, "utf8")).toBe("existing\n");
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("a mode asked for wins over the file's", async () => {
    await writeAtomic(file, "new\n", { mode: 0o600 });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("a host's own steps replace Node's (the browser engine sets memfs's)", async () => {
    const calls: string[] = [];
    setAtomicWriter({
      write: async (target, data) => { calls.push(`${target}=${String(data)}`); },
      syncFolder: async (at) => { calls.push(`sync ${at}`); },
    });
    await writeAtomic(file, "new\n");
    expect(calls).toEqual([`${file}=new\n`, `sync ${dirname(file)}`]);
    expect(await readFile(file, "utf8")).toBe("old\n");
  });
});

describeAtomicWriteMatrix("the server's writeAtomic, Node", { steps: ["open", "write", "sync", "rename"], retriesLockedRename: true }, () => {
  Object.assign(fault, { at: null, code: "EIO", locked: 0, steps: [] });
  waits.length = 0;
  return {
    write: (target, data, options) => writeAtomic(target, data, options),
    folder: async () => {
      const made = await mkdtemp(join(tmpdir(), "gumply-atomic-matrix-"));
      matrixDirs.push(made);
      return made;
    },
    seed: (target, text) => writeFile(target, text),
    read: (target) => readFile(target, "utf8"),
    temps: async (at) => (await readdir(at)).filter((name) => isGumplyTempName(name)),
    failAt: (step) => {
      fault.at = step;
      fault.code = "EIO";
    },
    lockedRename: {
      refuse: (times) => {
        fault.at = "rename-locked";
        fault.code = "EPERM";
        fault.locked = times;
      },
      waits: () => waits,
    },
    folderFlushedAfterRename: () => fault.steps.lastIndexOf("sync folder") > fault.steps.lastIndexOf("rename"),
  };
});
