import * as nodeFs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { atomicWriteSync, type AtomicSyncFs } from "../src/atomic-write-sync";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, SETTINGS_FILE } from "../src/settings";
import { replaceAppImage, type ReplaceFs } from "../src/updates";

/**
 * #q528r8s4: the desktop's synchronous writers replace a file in one safe step, as the sync
 * engine's `atomicWrite` does: a new temp (`wx`), the bytes, fsync, the rename (again while Windows
 * holds the file), then the folder's fsync. A failure up to and including the rename leaves the old
 * file and no temp.
 */

type Step = "open" | "write" | "fsync" | "rename" | "folder-open" | "folder-fsync";

/** node:fs, recording each step, and failing at `failAt` with `code` (`locked` times for a rename). */
function recording(failAt: Step | null = null, code = "EIO", locked = Infinity) {
  const steps: string[] = [];
  const folders = new Set<number>();
  const fail = (step: string) => {
    throw Object.assign(new Error(`${code}: ${step} failed (test)`), { code });
  };
  const fs: AtomicSyncFs & ReplaceFs = {
    ...nodeFs,
    openSync: ((path: nodeFs.PathLike, flags: nodeFs.OpenMode, mode?: nodeFs.Mode) => {
      const folder = flags === "r" && statSync(path).isDirectory();
      if (failAt === (folder ? "folder-open" : "open")) fail("open");
      const fd = nodeFs.openSync(path, flags, mode);
      if (folder) folders.add(fd);
      steps.push(folder ? "open folder" : `open ${String(flags)}`);
      return fd;
    }) as typeof nodeFs.openSync,
    writeSync: ((...args: Parameters<typeof nodeFs.writeSync>) => {
      if (failAt === "write") fail("write");
      steps.push("write");
      return (nodeFs.writeSync as (...inner: unknown[]) => number)(...args);
    }) as typeof nodeFs.writeSync,
    fsyncSync: (fd: number) => {
      const folder = folders.has(fd);
      if (failAt === (folder ? "folder-fsync" : "fsync")) fail("fsync");
      steps.push(folder ? "fsync folder" : "fsync");
      nodeFs.fsyncSync(fd);
    },
    renameSync: (from: nodeFs.PathLike, to: nodeFs.PathLike) => {
      if (failAt === "rename" && locked > 0) {
        locked -= 1;
        steps.push("rename refused");
        fail("rename");
      }
      steps.push("rename");
      nodeFs.renameSync(from, to);
    },
  };
  return { fs, steps };
}

let dir = "";
let file = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gumply-atomic-sync-"));
  file = join(dir, "data.json");
  writeFileSync(file, "old\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const leftovers = () => readdirSync(dir).filter((name) => name !== "data.json");

describe("atomicWriteSync (#q528r8s4)", () => {
  it("writes and flushes a new temp, renames it, then flushes the folder", () => {
    const { fs, steps } = recording();
    atomicWriteSync(file, "new\n", { fs });
    expect(steps).toEqual(["open wx", "write", "fsync", "rename", "open folder", "fsync folder"]);
    expect(readFileSync(file, "utf8")).toBe("new\n");
    expect(leftovers()).toEqual([]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  for (const at of ["open", "write", "fsync", "rename"] as const) {
    it(`a failure at ${at} leaves the old file and no temp, and is thrown`, () => {
      const { fs } = recording(at);
      expect(() => atomicWriteSync(file, "new\n", { fs, wait: () => undefined })).toThrow(/EIO/);
      expect(readFileSync(file, "utf8")).toBe("old\n");
      expect(leftovers()).toEqual([]);
    });
  }

  it("a rename Windows refuses for a moment is tried again", () => {
    const waits: number[] = [];
    const { fs, steps } = recording("rename", "EPERM", 2);
    atomicWriteSync(file, "new\n", { fs, wait: (ms) => waits.push(ms) });
    expect(waits).toEqual([100, 200]);
    expect(steps.slice(-5)).toEqual(["rename refused", "rename refused", "rename", "open folder", "fsync folder"]);
    expect(readFileSync(file, "utf8")).toBe("new\n");
  });

  it("gives up after five tries, with no temp left; another code isn't retried", () => {
    const waits: number[] = [];
    expect(() => atomicWriteSync(file, "new\n", { fs: recording("rename", "EBUSY").fs, wait: (ms) => waits.push(ms) })).toThrow(/EBUSY/);
    expect(waits).toEqual([100, 200, 300, 500]);
    expect(leftovers()).toEqual([]);
    waits.length = 0;
    expect(() => atomicWriteSync(file, "new\n", { fs: recording("rename", "EXDEV").fs, wait: (ms) => waits.push(ms) })).toThrow(/EXDEV/);
    expect(waits).toEqual([]);
  });

  for (const at of ["folder-open", "folder-fsync"] as const) {
    it(`a folder that can't be flushed (${at}, EPERM as on Windows) isn't a failure`, () => {
      atomicWriteSync(file, "new\n", { fs: recording(at, "EPERM").fs });
      expect(readFileSync(file, "utf8")).toBe("new\n");
    });
  }

  it("a real error flushing the folder is reported", () => {
    expect(() => atomicWriteSync(file, "new\n", { fs: recording("folder-fsync", "EIO").fs })).toThrow(/EIO/);
  });
});

describe("the desktop's synchronous writers go through it (#q528r8s4, one test per site)", () => {
  it("saveSettings: a flushed new temp, then the rename and the folder's flush", () => {
    const { fs, steps } = recording();
    saveSettings(dir, { ...DEFAULT_SETTINGS, recentVaults: ["/a"], uiState: {} }, fs);
    expect(steps).toEqual(["open wx", "write", "fsync", "rename", "open folder", "fsync folder"]);
    expect(loadSettings(dir).recentVaults).toEqual(["/a"]);
    expect(readdirSync(dir).filter((name) => name !== "data.json" && name !== SETTINGS_FILE)).toEqual([]);
  });

  it("replaceAppImage: the folder is flushed after the image's rename", () => {
    const downloaded = join(dir, "download.AppImage");
    const target = join(dir, "Gumply.AppImage");
    writeFileSync(downloaded, "new image");
    writeFileSync(target, "old image");
    const { fs, steps } = recording();
    expect(replaceAppImage(downloaded, target, fs)).toBe("installed");
    expect(steps.slice(steps.indexOf("rename"))).toEqual(["rename", "open folder", "fsync folder"]);
    expect(readFileSync(target, "utf8")).toBe("new image");
  });
});
