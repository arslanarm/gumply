import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deriveFrameKey,
  encodeLivePayload,
  encryptLiveFrame,
  generateVaultKeyBytes,
  LIVE_KIND_Y_UPDATE,
} from "@gumply/sync-crypto";
import { platform } from "@gumply/sync-engine/platform";
import { atomicWrite, setFsRetryLog, setFsRetryWait } from "@gumply/sync-engine/fs-retry";
import { writeGumplyFile } from "@gumply/sync-engine/gumply-file";
import { BaseCache, emptyIndex, saveIndex } from "@gumply/sync-engine/local-index";
import { saveBindings } from "@gumply/sync-engine/onboarding";
import { saveState, type SyncState } from "@gumply/sync-engine/loop";
import { saveOutbox, type OutboxEntry } from "@gumply/sync-engine/outbox";
import { LiveDocStore } from "@gumply/sync-engine/live/live-doc";
import { createLiveOutbox } from "@gumply/sync-engine/live/live-outbox";
import { SafeStorageTokenStore, type SafeStorageLike } from "../../src/sync-token-store.js";
import { SyncKeysStore } from "../../src/sync/keys-store.js";
import { cacheMemberNames } from "../../src/sync/member-names.js";
import { recordMember } from "../../src/sync/members-store.js";
import { appendNotes } from "../../src/sync/notes-store.js";
import { clearTurnedOff, markTurnedOff } from "../../src/sync/turned-off.js";
import { clearPendingForVault, recordPendingSelfWrap } from "../../src/sync/share.js";

/**
 * #tyvz9xxz (docs/engineering.md §6): every whole-file write of the sync engine and the desktop's
 * sync app data goes through one helper, `atomicWrite`: a flushed temp beside the file, a rename
 * that is tried again while Windows holds the file, then the folder flushed. A failure before the
 * rename leaves the old file exactly as it was and no temp behind.
 */

const TEMP = /^\.~gumply-[0-9a-f]{16}\.tmp$/;
const dirs: string[] = [];
async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gumply-atomic-"));
  dirs.push(dir);
  return dir;
}
const temps = async (dir: string) => (await readdir(dir)).filter((name) => TEMP.test(name));
const held = () => Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM", syscall: "rename" });

beforeEach(() => setFsRetryWait(async () => undefined));
afterEach(async () => {
  vi.restoreAllMocks();
  setFsRetryWait(null);
  setFsRetryLog(null);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("atomicWrite", () => {
  it("replaces the file, 0o600 by default, and leaves nothing else in the folder", async () => {
    const dir = await scratch();
    const file = join(dir, "sub", "state.json");
    await atomicWrite(file, "first");
    await atomicWrite(file, new TextEncoder().encode("second"));
    expect(await readFile(file, "utf8")).toBe("second");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(dir, "sub"))).toEqual(["state.json"]);
  });

  it("a mode can be given (a file in the person's vault)", async () => {
    const dir = await scratch();
    await atomicWrite(join(dir, "graph.json"), "{}", { mode: 0o644 });
    expect((await stat(join(dir, "graph.json"))).mode & 0o777).toBe(0o644);
  });

  // An injected failure at each step before the rename: the old file stays, no temp is left.
  const steps: Array<[string, (file: string) => void]> = [
    ["open", () => {
      const real = platform().fs.open;
      vi.spyOn(platform().fs, "open").mockImplementation((async (path: string, flags?: string, mode?: number) => {
        if (TEMP.test(basename(path))) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        return real(path, flags, mode);
      }) as never);
    }],
    ["write", () => wrapTempHandle("writeFile")],
    ["flush", () => wrapTempHandle("sync")],
    ["rename", () => {
      vi.spyOn(platform().fs, "rename").mockRejectedValue(Object.assign(new Error("EIO"), { code: "EIO" }));
    }],
  ];
  function wrapTempHandle(method: "writeFile" | "sync"): void {
    const real = platform().fs.open;
    vi.spyOn(platform().fs, "open").mockImplementation((async (path: string, flags?: string, mode?: number) => {
      const handle = await real(path, flags, mode);
      if (TEMP.test(basename(path))) {
        handle[method] = (async () => {
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        }) as never;
      }
      return handle;
    }) as never);
  }
  for (const [step, inject] of steps) {
    it(`a failure at "${step}" leaves the old file intact and no temp file`, async () => {
      const dir = await scratch();
      const file = join(dir, "index.json");
      await atomicWrite(file, "old");
      inject(file);
      await expect(atomicWrite(file, "new")).rejects.toMatchObject({ code: expect.any(String) });
      vi.restoreAllMocks();
      expect(await readFile(file, "utf8")).toBe("old");
      expect(await temps(dir)).toEqual([]);
    });
  }

  it("a crash between the flushed temp and the rename (beforeRename) leaves the old file and no temp", async () => {
    const dir = await scratch();
    const file = join(dir, "page.ydoc");
    await atomicWrite(file, "old");
    await expect(atomicWrite(file, "new", { beforeRename: async () => { throw new Error("killed"); } })).rejects.toThrow("killed");
    expect(await readFile(file, "utf8")).toBe("old");
    expect(await temps(dir)).toEqual([]);
  });

  it("a rename Windows refuses for a moment is tried again; the folder is flushed after it", async () => {
    const dir = await scratch();
    const file = join(dir, "vaults.json");
    const logs: string[] = [];
    setFsRetryLog((line) => logs.push(line));
    const order: string[] = [];
    const realRename = platform().fs.rename;
    let refused = false;
    vi.spyOn(platform().fs, "rename").mockImplementation(async (from, to) => {
      if (!refused) {
        refused = true;
        throw held();
      }
      order.push("rename");
      return realRename(from, to);
    });
    const realOpen = platform().fs.open;
    vi.spyOn(platform().fs, "open").mockImplementation((async (path: string, flags?: string, mode?: number) => {
      if (path === dir) order.push("folder");
      return realOpen(path, flags, mode);
    }) as never);
    await atomicWrite(file, "content");
    expect(await readFile(file, "utf8")).toBe("content");
    expect(logs).toEqual(["fs_retry:rename:EPERM:1"]);
    expect(order).toEqual(["rename", "folder"]);
  });
});

/**
 * Watches one write of `target` through the engine's file system: a `.~gumply-*.tmp` beside it opened
 * exclusively, a first rename refused with EPERM (a plain rename would fail the write), then the
 * folder opened for its flush after the rename.
 */
async function expectAtomic(target: string, write: () => Promise<unknown>): Promise<void> {
  const events: string[] = [];
  const realOpen = platform().fs.open;
  vi.spyOn(platform().fs, "open").mockImplementation((async (path: string, flags?: string, mode?: number) => {
    if (dirname(path) === dirname(target) && TEMP.test(basename(path))) events.push(`temp:${flags}`);
    if (path === dirname(target) && events.includes("rename")) events.push("folder");
    return realOpen(path, flags, mode);
  }) as never);
  const realRename = platform().fs.rename;
  let refused = false;
  vi.spyOn(platform().fs, "rename").mockImplementation(async (from, to) => {
    if (to === target && !refused) {
      refused = true;
      throw held();
    }
    if (to === target) events.push("rename");
    return realRename(from, to);
  });
  await write();
  vi.restoreAllMocks();
  expect(refused).toBe(true);
  expect(events.filter((event) => ["temp:wx", "rename", "folder"].includes(event)).slice(0, 3)).toEqual(["temp:wx", "rename", "folder"]);
  expect(await temps(dirname(target))).toEqual([]);
  await stat(target);
}

const safe: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, "utf8"),
  decryptString: (buffer) => buffer.toString("utf8"),
  getSelectedStorageBackend: () => "gnome_libsecret",
};

describe("each write site goes through atomicWrite (#tyvz9xxz, one test per site)", () => {
  it("gumply-file: a vault's .gumply file, with the vault's usual permissions", async () => {
    const root = await scratch();
    await expectAtomic(join(root, ".gumply", "graph.json"), () => writeGumplyFile(root, "graph.json", "{}"));
    expect((await stat(join(root, ".gumply", "graph.json"))).mode & 0o777).toBe(0o666 & ~process.umask());
  });

  it("local-index: the sync index", async () => {
    const dir = await scratch();
    await expectAtomic(join(dir, "index.json"), () => saveIndex(join(dir, "index.json"), emptyIndex()));
  });

  it("local-index: a merge base in the base cache", async () => {
    const dir = await scratch();
    const bytes = new TextEncoder().encode("# Page\n");
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(bytes).digest("hex");
    await expectAtomic(join(dir, hash), () => new BaseCache(dir).put("page", bytes));
  });

  it("onboarding: vaults.json", async () => {
    const dir = await scratch();
    await expectAtomic(join(dir, "vaults.json"), () => saveBindings(dir, []));
  });

  it("loop: a binding's state.json", async () => {
    const dir = await scratch();
    const state = { v: 1, status: "running" } as unknown as SyncState;
    await expectAtomic(join(dir, "state.json"), () => saveState(dir, state));
  });

  it("outbox: the pending upload", async () => {
    const dir = await scratch();
    const file = join(dir, "pending.json");
    await expectAtomic(file, () => saveOutbox(file, { id: "o1" } as unknown as OutboxEntry));
  });

  it("live-doc: a page's .ydoc (was a plain rename)", async () => {
    const dir = await scratch();
    const store = new LiveDocStore({ dir, pageKey: "page-1" });
    await expectAtomic(store.path, () => store.write(new Uint8Array([1, 2, 3]), "session-a"));
  });

  it("live-outbox: a page's live outbox", async () => {
    const dir = await scratch();
    const frameKey = await deriveFrameKey(generateVaultKeyBytes(), "vault-1");
    const outbox = createLiveOutbox({ dir, vaultId: "vault-1", fileId: "page-1", keyForEpoch: async () => frameKey });
    const frame = await encryptLiveFrame({
      frameKey,
      epoch: 1,
      sender: { account: "acct", device: "dev-a" },
      counter: 1,
      vaultId: "vault-1",
      fileId: "page-1",
      sessionId: "sess-1",
      kind: LIVE_KIND_Y_UPDATE,
      payload: encodeLivePayload("Laptop", new Uint8Array([1])),
    });
    await expectAtomic(outbox.path(), () => outbox.append(frame, "sess-1"));
  });

  it("sync-token-store: the signed-in session", async () => {
    const dir = await scratch();
    const file = join(dir, "session.json");
    const session = { issuer: "https://id.example", clientId: "c", accountId: "a", accessToken: "t", expiresAt: 1 };
    await expectAtomic(file, () => new SafeStorageTokenStore(file, safe).save(session));
  });

  it("keys-store: the device's keys", async () => {
    const dir = await scratch();
    const file = join(dir, "keys.json");
    const material = { version: 1, accountId: "a", deviceId: "d", deviceName: "D", devicePublicKey: "p", devicePrivatePkcs8: "s", deviceAuthPublicKey: "ap", deviceAuthPrivatePkcs8: "as", setupConfirmed: true } as const;
    await expectAtomic(file, () => new SyncKeysStore(file, safe).save(material));
  });

  it("member-names: a vault's member names", async () => {
    const dir = await scratch();
    await expectAtomic(join(dir, "member-names", "v1.json"), () => cacheMemberNames(dir, "v1", [{ accountId: "a1", email: "someone@example.com" } as never]));
  });

  it("members-store: a verified member", async () => {
    const dir = await scratch();
    await expectAtomic(join(dir, "members.json"), () => recordMember(dir, { accountId: "a1", publicKey: "k1", verifiedAt: "2026-01-01", how: "member-code" }));
  });

  it("notes-store: came-back notes", async () => {
    const dir = await scratch();
    await expectAtomic(join(dir, "b1", "notes.json"), () => appendNotes(dir, "b1", 1, [{ fileId: "f1", path: "x.md", device: "Laptop" }]));
  });

  it("turned-off: marking a folder turned off", async () => {
    const dir = await scratch();
    await expectAtomic(join(dir, "turned-off.json"), () => markTurnedOff(dir, dir, "v1"));
  });

  it("turned-off: clearing it", async () => {
    const dir = await scratch();
    await markTurnedOff(dir, dir, "v1");
    await expectAtomic(join(dir, "turned-off.json"), () => clearTurnedOff(dir, dir));
  });

  it("share: a pending self-wrap (was written in place)", async () => {
    const dir = await scratch();
    await expectAtomic(join(dir, "pending-share.json"), () => recordPendingSelfWrap(dir, "v1", 2));
  });

  it("share: clearing a vault's pending self-wrap (was written in place)", async () => {
    const dir = await scratch();
    await writeFile(join(dir, "pending-share.json"), JSON.stringify([{ vaultId: "v1", epochs: [2] }, { vaultId: "v2", epochs: [1] }]));
    await expectAtomic(join(dir, "pending-share.json"), () => clearPendingForVault(dir, "v1"));
  });
});

/**
 * The sites only reached inside larger flows (loop's vaults.json updates, onboarding's
 * pending-vault.json, the share controller's rotation and pending files, the shared vaults'
 * records) are held by this check: no source here writes or renames a file by hand.
 */
describe("no hand-made file replacement left in the sync code (#tyvz9xxz)", () => {
  it("only fs-retry.ts writes and renames", () => {
    const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
    const roots = ["packages/sync-engine/src", "apps/desktop/src/sync", "apps/desktop/src/sync-token-store.ts"].map((path) => join(repo, path));
    const files: string[] = [];
    const walk = (path: string) => {
      if (statSync(path).isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
      else if (path.endsWith(".ts")) files.push(path);
    };
    roots.forEach(walk);
    expect(files.length).toBeGreaterThan(50);
    const offenders: string[] = [];
    for (const file of files) {
      if (file.endsWith(join("sync-engine", "src", "fs-retry.ts"))) continue;
      readFileSync(file, "utf8").split("\n").forEach((line, index) => {
        if (/\b(writeFile|writeFileSync|rename|renameSync)\(/.test(line)) offenders.push(`${relative(repo, file)}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
