import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectFolderSync, folderSyncMessageKey } from "../../../src/sync/engine/folder-sync.js";

const dirs: string[] = [];
async function folder(...parts: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gumply-folder-sync-"));
  dirs.push(root);
  const path = join(root, ...parts);
  await mkdir(path, { recursive: true });
  return path;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("folder-sync detection", () => {
  it("finds Syncthing's .stfolder marker", async () => {
    const root = await folder("vault");
    await writeFile(join(root, ".stfolder"), "");
    expect(await detectFolderSync(root)).toBe("syncthing");
    expect(folderSyncMessageKey("syncthing")).toBe("sync.folderSync.syncthing");
  });

  it("finds the Dropbox root and its cache", async () => {
    const first = await folder("Dropbox", "vault");
    await mkdir(join(first, ".dropbox"));
    expect(await detectFolderSync(first)).toBe("dropbox");
    const second = await folder("Dropbox", "other");
    await mkdir(join(second, ".dropbox.cache"));
    expect(await detectFolderSync(second)).toBe("dropbox");
  });

  it("finds an iCloud Drive path (macOS Mobile Documents)", async () => {
    const root = await folder("Library", "Mobile Documents", "com~apple~CloudDocs", "vault");
    expect(await detectFolderSync(root)).toBe("icloud");
  });

  it("finds OneDrive from the environment and from the path component", async () => {
    const root = await folder("OneDrive - Contoso", "vault");
    expect(await detectFolderSync(root)).toBe("onedrive");
    const plain = await folder("vault");
    expect(await detectFolderSync(plain, { OneDrive: plain })).toBe("onedrive");
  });

  it("finds Nextcloud and Yandex.Disk roots", async () => {
    expect(await detectFolderSync(await folder("Nextcloud", "vault"))).toBe("nextcloud");
    expect(await detectFolderSync(await folder("Yandex.Disk", "vault"))).toBe("yandex");
  });

  it("does not treat an ordinary name like 'OneDrive notes' as a sync root", async () => {
    expect(await detectFolderSync(await folder("OneDrive notes", "vault"))).toBeNull();
  });

  it("returns null for an ordinary folder", async () => {
    expect(await detectFolderSync(await folder("notes", "vault"))).toBeNull();
  });
});
