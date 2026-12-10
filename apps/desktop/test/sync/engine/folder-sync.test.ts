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
    expect(await detectFolderSync(root, {})).toMatchObject({ tool: "syncthing", level: "block" });
    expect(folderSyncMessageKey("syncthing")).toBe("sync.folderSync.syncthing");
  });

  it("finds the Dropbox root and its cache", async () => {
    const first = await folder("Dropbox", "vault");
    await writeFile(join(first, ".dropbox"), "");
    expect(await detectFolderSync(first, {})).toMatchObject({ tool: "dropbox", level: "block" });
    const second = await folder("Dropbox", "other");
    await mkdir(join(second, ".dropbox.cache"));
    expect(await detectFolderSync(second, {})).toMatchObject({ tool: "dropbox", level: "block" });
  });

  it("finds an iCloud Drive path (macOS Mobile Documents)", async () => {
    const root = await folder("Library", "Mobile Documents", "com~apple~CloudDocs", "vault");
    expect(await detectFolderSync(root, {})).toMatchObject({ tool: "icloud", level: "block" });
  });

  it("finds OneDrive from the environment and from the path component", async () => {
    const root = await folder("OneDrive - Contoso", "vault");
    expect(await detectFolderSync(root, {})).toMatchObject({ tool: "onedrive", level: "warn" });
    const plain = await folder("vault");
    expect(await detectFolderSync(plain, { OneDrive: plain })).toMatchObject({ tool: "onedrive", level: "block" });
  });

  it("finds Nextcloud and Yandex.Disk roots", async () => {
    expect(await detectFolderSync(await folder("Nextcloud", "vault"), {})).toMatchObject({ tool: "nextcloud", level: "warn" });
    expect(await detectFolderSync(await folder("Yandex.Disk", "vault"), {})).toMatchObject({ tool: "yandex", level: "warn" });
  });

  it("does not treat an ordinary name like 'OneDrive notes' as a sync root", async () => {
    expect(await detectFolderSync(await folder("OneDrive notes", "vault"), {})).toBeNull();
  });

  it("does not treat Dropbox's ~/.dropbox settings directory as a sync root", async () => {
    const home = await folder("home");
    await mkdir(join(home, ".dropbox"));
    const vault = join(home, "Notes");
    await mkdir(vault, { recursive: true });
    expect(await detectFolderSync(vault, {})).toBeNull();
  });

  it("checks markers in the vault and every parent", async () => {
    const dropbox = await folder("Dropbox");
    const notes = join(dropbox, "Notes");
    await mkdir(notes, { recursive: true });
    await writeFile(join(dropbox, ".dropbox"), "");
    expect(await detectFolderSync(notes, {})).toMatchObject({ tool: "dropbox", level: "block", at: dropbox });

    const sync = await folder("Sync");
    const deep = join(sync, "a", "b", "vault");
    await mkdir(deep, { recursive: true });
    await writeFile(join(sync, ".stfolder"), "");
    expect(await detectFolderSync(deep, {})).toMatchObject({ tool: "syncthing", level: "block", at: sync });
  });

  it("finds Nextcloud's marker files at the sync root", async () => {
    const root = await folder("Cloud", "vault");
    const cloud = join(root, "..");
    await writeFile(join(cloud, ".sync_abc.db"), "");
    expect(await detectFolderSync(root, {})).toMatchObject({ tool: "nextcloud", level: "block", at: cloud });
  });

  it("returns null for an ordinary folder", async () => {
    expect(await detectFolderSync(await folder("notes", "vault"), {})).toBeNull();
  });
});
