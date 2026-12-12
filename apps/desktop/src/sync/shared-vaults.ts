/**
 * #tcue7arx: an accepted invitation always becomes its own new local vault.
 * The open vault is never linked to it: linking merges both ways, so it would
 * send the invitee's private notes to everyone in the shared vault.
 *
 * Accept makes an empty folder, records it (app data, written before the
 * server is told), accepts, then opens the folder as a vault. The link itself
 * runs in `finish()` on every open of a recorded folder, so a crash, a lost
 * network or a cancelled switch is picked up the next time it is opened.
 *
 * "Download…" in Account (#e38iyzkh) takes the same way for a vault the account already has:
 * it needs no accepting, so only the folder is made and linked.
 *
 * No Electron import, so this is unit-tested directly.
 */
import { createHmac, randomBytes } from "node:crypto";
import { kindOf } from "@gumply/sync-engine/scan";
import { constants, existsSync, realpathSync, statSync } from "node:fs";
import { access, mkdir, mkdtemp, readdir, readFile, rmdir, stat } from "node:fs/promises";
import { atomicWrite } from "@gumply/sync-engine/fs-retry";
import { basename, dirname, join, relative, isAbsolute, resolve } from "node:path";
import { findBindingFor } from "./binding-match.js";
import { loadBindings, updateBindings } from "./engine/onboarding.js";
import type { SyncEngineHost } from "./engine-host.js";
import type { InviteListItem, ShareController } from "./share.js";

interface SharedRow {
  folder: string;
  /**
   * The folder itself ({@link folderId}): another one put at the same path is never linked.
   * Empty once that happened; the row then only tells the person that the folder isn't connected.
   */
  folderId: string;
  vaultId: string;
  inviteId: string;
}

/** The vault a new folder is made for. `own`: the account's own vault, so its folder gets the vault's `name`. */
export type NewVault = Pick<InviteListItem, "id" | "vaultId" | "inviterEmail"> & { own?: boolean; name?: string };

/** In place of an invitation's id, in the record of a downloaded vault. */
const DOWNLOAD = "download";

export interface SharedVaultDeps {
  syncDir: string;
  /** Where new shared vaults go, best first (Documents/Gumply, then its fallbacks). */
  parents: () => string[];
  /** Every vault folder the app knows (the rail and the open one). */
  knownVaults: () => string[];
  /** The new vault's name, in the interface language. */
  nameFor: (email: string | null, own: boolean) => string;
  /** The native folder dialog; null when cancelled. */
  pickParent: (current: string | null) => Promise<string | null>;
  /** Add the folder to the vault rail and switch to it. May end without switching (unsaved changes). */
  open: (folder: string) => Promise<void>;
  openRoot: () => string | null;
  host: () => Pick<SyncEngineHost, "detect" | "previewLinkFolder"> | null;
  /** `folder`: with `folder_not_writable`, the folder Windows (or the system) didn't let Gumply write to. */
  publish?: (state: { kind: "vault"; vaultId: string; state: "pending" | "error"; error?: string; folder?: string }) => void;
  log: (code: string) => void;
}

const fail = (code: string) => Object.assign(new Error(code), { code });
const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "failed";
};

/** Codes of a write the system refused, or of a file held by another program for longer than its retries. */
const NOT_WRITABLE = new Set(["EACCES", "EPERM", "EROFS", "EBUSY"]);
/** A link that failed this way is tried again after these waits (the engine already retried each rename). */
export const LINK_RETRY_WAITS_MS: readonly number[] = [1_000, 3_000];

/**
 * #4agaezh5: `shared-vault: <code> <step>[:<syscall>] <where>` for the log. Never an absolute path
 * (the person's user name is in it): `sync:<path>` for Gumply's own files in the sync folder, and in
 * the vault `vault:<path>` only for Gumply's own (`.gumply/<file>`); a note, a folder or a page's ink
 * (named after the page) is `vault:<kind>#<hash>` (#tyvz9xxz, docs/engineering.md §1.3), the hash keyed
 * with `logKey` so a short name can't be guessed from the log by trying names. `-` when the path is in
 * neither.
 */
export function stepLine(step: string, error: unknown, roots: { vault: string; syncDir: string; logKey: Uint8Array }): string {
  const { syscall, path } = (error ?? {}) as { syscall?: unknown; path?: unknown };
  let where = "-";
  if (typeof path === "string") {
    for (const [label, root] of [["vault", roots.vault], ["sync", roots.syncDir]] as const) {
      const rest = relative(root, path);
      if (!rest.startsWith("..") && !isAbsolute(rest)) {
        const inside = (rest || ".").split("\\").join("/");
        where = label === "vault" ? vaultPlace(inside, roots.logKey) : `sync:${inside}`;
        break;
      }
    }
  }
  return `shared-vault: ${codeOf(error)} ${step}${typeof syscall === "string" ? `:${syscall}` : ""} ${where}`;
}

/** Where in the vault, for a log line: Gumply's own files by name; anything of the person's as its kind and a short hash. */
function vaultPlace(path: string, key: Uint8Array): string {
  const parts = path.split("/");
  if (path === "." || path === ".gumply" || (parts.length === 2 && parts[0] === ".gumply")) return `vault:${path}`;
  return `vault:${kindOf(path)}#${createHmac("sha256", key).update(path).digest("hex").slice(0, 8)}`;
}

/**
 * Which folder this is, whatever its path. Both parts are needed: a new folder often gets the
 * inode of the one just deleted. Null when it can't be read, which is not a different folder.
 */
async function folderId(folder: string): Promise<string | null> {
  try {
    const facts = await stat(folder, { bigint: true });
    return facts.isDirectory() ? `${facts.ino}:${facts.birthtimeNs}` : null;
  } catch {
    return null;
  }
}

/** A folder name every desktop file system takes. */
export function safeFolderName(name: string): string {
  // eslint-disable-next-line no-control-regex
  let safe = name.normalize("NFC").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").slice(0, 100);
  // A vault's own name can be in any script: at most 255 bytes on Linux, with room for " (2)".
  while (Buffer.byteLength(safe) > 200) safe = Array.from(safe).slice(0, -1).join("");
  safe = safe.replace(/^[\s.]+|[\s.]+$/g, "");
  // Windows keeps these for devices, also with an ending.
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(safe)) safe = `${safe.split(".")[0]}-${safe.slice(safe.split(".")[0]!.length)}`;
  return safe || "Gumply";
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The real path of a folder that may not exist yet: its nearest existing parent decides. */
function realFuture(path: string): string {
  const target = resolve(path);
  if (existsSync(target) || dirname(target) === target) return real(target);
  return join(realFuture(dirname(target)), basename(target));
}

const inside = (child: string, parent: string): boolean => {
  const rest = relative(parent, child);
  return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
};

/** Whether `path` is a vault or lies in one: a new vault there would become part of it. */
export function insideVault(path: string, knownVaults: readonly string[]): boolean {
  const target = realFuture(path);
  if (knownVaults.some((vault) => inside(target, real(vault)))) return true;
  for (let dir = target; ; dir = dirname(dir)) {
    for (const marker of [".gumply", ".obsidian"]) {
      try {
        if (statSync(join(dir, marker)).isDirectory()) return true;
      } catch {
        // no marker here
      }
    }
    if (dirname(dir) === dir) return false;
  }
}

/** What a failed write in a folder means for the person who chose it. */
function placeError(error: unknown): unknown {
  const code = codeOf(error);
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return fail("folder_not_writable");
  if (code === "ENOENT" || code === "ENOTDIR") return fail("folder_gone");
  return error;
}

/**
 * `name`, or `name (2)`, `name (3)`… when that folder exists. Never an existing folder.
 * `parent` itself is made only with `makeParent`: a chosen place that is gone may be an
 * unplugged drive, and the vault would land under its mount point instead.
 */
export async function createNewFolder(parent: string, name: string, makeParent: boolean): Promise<string> {
  if (makeParent) await mkdir(parent, { recursive: true });
  for (let index = 1; ; index += 1) {
    const folder = join(parent, index === 1 ? name : `${name} (${index})`);
    try {
      await mkdir(folder);
      return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export class SharedVaults {
  /** Picked in the dialog, for the invitation being accepted now. */
  private chosenParent: string | null = null;
  /** The place the person was last shown: accepting uses it or refuses, never another one. */
  private offered: string | null = null;
  private readonly finishing = new Map<string, Promise<boolean>>();
  private busy = false;
  /** #tyvz9xxz: keys the hashes that stand for note paths in the log; new each run, never stored. */
  private readonly logKey = randomBytes(32);

  constructor(private readonly deps: SharedVaultDeps) {}

  private file(): string {
    return join(this.deps.syncDir, "shared-vaults.json");
  }

  private async rows(): Promise<SharedRow[]> {
    let text: string;
    try {
      text = await readFile(this.file(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const data = JSON.parse(text) as unknown;
      if (!Array.isArray(data)) return [];
      return data.filter((row): row is SharedRow =>
        [row?.folder, row?.folderId, row?.vaultId, row?.inviteId].every((value) => typeof value === "string"));
    } catch {
      return [];
    }
  }

  private async save(rows: SharedRow[]): Promise<void> {
    await atomicWrite(this.file(), JSON.stringify(rows));
  }

  private async forget(folder: string): Promise<void> {
    await this.save((await this.rows()).filter((row) => row.folder !== folder));
  }

  /**
   * The folder recorded for this same invitation, if accepting again may use it: it is the one
   * we made, still empty and not linked. Files in it would be uploaded, so it is never reused then.
   * A download also takes the one left from accepting, when the switch to it was cancelled.
   */
  private async reusable(invite: Pick<NewVault, "id" | "vaultId">): Promise<string | null> {
    if (this.chosenParent) return null;
    const row = (await this.rows()).find((item) => item.vaultId === invite.vaultId && (invite.id === DOWNLOAD || item.inviteId === invite.id));
    if (!row || (await folderId(row.folder)) !== row.folderId) return null;
    if ((await loadBindings(this.deps.syncDir)).bindings.some((binding) => binding.localFolder === row.folder)) return null;
    const names = await readdir(row.folder).catch(() => null);
    // `.gumply/` is what the app itself writes in a vault it opens.
    return names?.every((name) => name === ".gumply") ? row.folder : null;
  }

  private placeFile(): string {
    return join(this.deps.syncDir, "shared-place.json");
  }

  /** The place chosen last time, if a new vault can still go there. The choice itself is kept: a drive comes back. */
  private async remembered(): Promise<string | null> {
    try {
      const parent = (JSON.parse(await readFile(this.placeFile(), "utf8")) as { parent?: unknown } | null)?.parent;
      if (typeof parent !== "string" || !isAbsolute(parent)) return null;
      if (!(await stat(parent)).isDirectory()) return null;
      await access(parent, constants.W_OK | constants.X_OK);
      if (insideVault(parent, this.deps.knownVaults()) || (await this.deps.host()?.detect(parent))) return null;
      return parent;
    } catch {
      return null;
    }
  }

  private async remember(parent: string): Promise<void> {
    try {
      await atomicWrite(this.placeFile(), JSON.stringify({ parent }));
    } catch (error) {
      // Only the next suggestion is lost.
      this.deps.log(`shared-vault: ${codeOf(error)}`);
    }
  }

  private folderName(invite: NewVault): string {
    return safeFolderName((invite.own && invite.name) || this.deps.nameFor(invite.inviterEmail, invite.own === true));
  }

  private async parent(): Promise<string | null> {
    return this.chosenParent
      ?? (await this.remembered())
      ?? this.deps.parents().find((parent) => !insideVault(parent, this.deps.knownVaults()))
      ?? null;
  }

  /** The folder the invitation will open in, for display; null when the user has to choose. */
  async location(invite: NewVault): Promise<{ folder: string | null }> {
    const recorded = await this.reusable(invite).catch(() => null);
    if (recorded) return { folder: recorded };
    const parent = await this.parent();
    this.offered = parent;
    if (!parent) return { folder: null };
    const name = this.folderName(invite);
    let folder = join(parent, name);
    for (let index = 2; existsSync(folder); index += 1) folder = join(parent, `${name} (${index})`);
    return { folder };
  }

  /** "Choose folder…": where the new vault's folder goes. Cancel keeps the old place. */
  async choose(invite: NewVault): Promise<{ folder: string | null; picked: boolean }> {
    const picked = await this.deps.pickParent(await this.parent());
    if (picked) {
      await this.check(picked);
      // Asking the disk is the only sure test; permissions alone don't tell on Windows.
      await mkdtemp(join(picked, ".gumply-")).then(rmdir).catch((error: unknown) => { throw placeError(error); });
      this.chosenParent = picked;
      await this.remember(picked);
    }
    return { ...(await this.location(invite)), picked: picked !== null };
  }

  private async check(parent: string): Promise<void> {
    if (insideVault(parent, this.deps.knownVaults())) throw fail("folder_in_vault");
    const host = this.deps.host();
    if (!host) throw fail("not_ready");
    if (await host.detect(parent)) throw fail("folder_synced");
  }

  async accept(
    share: Pick<ShareController, "accept">,
    invite: NewVault,
    options: { codeConfirmed: boolean; qr: string },
  ): Promise<{ vaultId: string; opened: boolean }> {
    return this.create(invite, () => share.accept(invite.id, options));
  }

  /** What the place picker and {@link download} work on, for a vault this account already has. */
  downloadOf(vault: { vaultId: string; ownerEmail: string | null; own: boolean; name?: string }): NewVault {
    return { id: DOWNLOAD, vaultId: vault.vaultId, inviterEmail: vault.ownerEmail, own: vault.own, ...(vault.name ? { name: vault.name } : {}) };
  }

  /** "Download…": a new folder for a vault that isn't on this computer. The open vault is not touched. */
  async download(vault: NewVault): Promise<{ vaultId: string; opened: boolean }> {
    if (await this.localFolder(vault.vaultId)) throw fail("already_here");
    return this.create(vault, async () => undefined);
  }

  /**
   * This computer's folder of a synced vault, if it is there: the open one first, as a vault can
   * have two. Another folder at the same path (`folderReplaced`) is not that vault.
   */
  async localFolder(vaultId: string): Promise<string | null> {
    const { bindings } = await loadBindings(this.deps.syncDir);
    const open = this.deps.openRoot();
    // Found by real path too: the open vault may have been reached through a symlink.
    const opened = await findBindingFor(bindings, open);
    if (open && opened?.vaultId === vaultId && !opened.folderReplaced && (await folderId(open))) return open;
    for (const binding of bindings) {
      if (binding.vaultId !== vaultId || !(await folderId(binding.localFolder))) continue;
      if (!(await findBindingFor([binding], binding.localFolder))?.folderReplaced) return binding.localFolder;
    }
    return null;
  }

  /** "Open": switch to this computer's folder of a synced vault. */
  async openLocal(vaultId: string): Promise<{ opened: boolean }> {
    const folder = await this.localFolder(vaultId);
    if (!folder) throw fail("not_here");
    if (this.deps.openRoot() !== folder) await this.deps.open(folder);
    return { opened: this.deps.openRoot() === folder };
  }

  private async create(invite: NewVault, confirm: () => Promise<unknown>): Promise<{ vaultId: string; opened: boolean }> {
    if (this.busy) throw fail("busy");
    this.busy = true;
    try {
      const recorded = await this.reusable(invite);
      const folder = recorded ?? (await this.newFolder(invite));
      try {
        // A deleted vault may have left a binding at this path. Its index would make
        // the empty folder look like "everything was deleted here".
        await updateBindings(this.deps.syncDir, (bindings) =>
          bindings.some((binding) => binding.localFolder === folder) ? bindings.filter((binding) => binding.localFolder !== folder) : null);
        // Before the server hears about it, so a crash after accepting still knows the folder.
        // Older rows for this path or this vault go: one folder, one shared vault.
        const others = (await this.rows()).filter((row) => row.folder !== folder && row.vaultId !== invite.vaultId);
        const id = await folderId(folder);
        if (!id) throw fail("folder_missing");
        await this.save([...others, { folder, folderId: id, vaultId: invite.vaultId, inviteId: invite.id }]);
        await confirm();
      } catch (error) {
        // wrapping_incomplete: accepted, and `repairPending` stores our own key copy later.
        // accept_unconfirmed: the answer was lost. Keep the folder, as the invitation may be
        // gone from the list; linking is tried until it works, or the user accepts again.
        if (!["wrapping_incomplete", "accept_unconfirmed"].includes(codeOf(error))) {
          if (!recorded) {
            await this.forget(folder).catch(() => undefined);
            // Only ever an empty folder: `rmdir` refuses anything else.
            await rmdir(folder).catch(() => undefined);
          }
          throw error;
        }
      }
      this.chosenParent = null;
      this.offered = null;
      await this.deps.open(folder);
      return { vaultId: invite.vaultId, opened: this.deps.openRoot() === folder };
    } finally {
      this.busy = false;
    }
  }

  private async newFolder(invite: NewVault): Promise<string> {
    const parent = this.chosenParent ?? this.offered ?? (await this.parent());
    if (!parent) throw fail("folder_needed");
    try {
      await this.check(parent);
      return await createNewFolder(parent, this.folderName(invite), this.deps.parents().includes(parent));
    } catch (failure) {
      const error = placeError(failure);
      // This place can't be used: suggest one again instead of refusing it every time.
      if (codeOf(error).startsWith("folder_")) {
        this.chosenParent = null;
        this.offered = null;
      }
      throw error;
    }
  }

  /** The shared vault this folder still has to be linked to, if any. */
  async pendingFor(folder: string | null): Promise<string | undefined> {
    if (!folder) return undefined;
    const row = (await this.rows()).find((item) => item.folder === folder);
    return row && (await folderId(folder)) === row.folderId ? row.vaultId : undefined;
  }

  /** The folder was made for a shared vault, but isn't connected to it and won't be by itself. */
  async notConnected(folder: string | null): Promise<boolean> {
    if (!folder || !(await this.rows()).some((row) => row.folder === folder && row.folderId === "")) return false;
    return !(await findBindingFor((await loadBindings(this.deps.syncDir)).bindings, folder));
  }

  /**
   * A record for this path whose folder was replaced by another one is void. So is a link to
   * that vault that stopped halfway: an ordinary round would find it by path and upload the new folder.
   */
  private async discardReplaced(folder: string): Promise<void> {
    const row = (await this.rows()).find((item) => item.folder === folder);
    if (!row) return;
    const { bindings } = await loadBindings(this.deps.syncDir);
    const binding = bindings.find((item) => item.localFolder === folder);
    if (!row.folderId) {
      // Already void. A link made by hand since then is an ordinary one.
      if (binding) await this.forget(folder);
      return;
    }
    const now = await folderId(folder);
    if (now === row.folderId && (!binding || binding.vaultId === row.vaultId)) return;
    // Not there at all (an unplugged drive): nothing to link, and the record may still be right.
    if (now === null) return;
    if (now !== row.folderId && binding?.vaultId === row.vaultId) {
      await updateBindings(this.deps.syncDir, (current) => current.filter((item) => item.bindingId !== binding.bindingId));
    }
    this.deps.log("shared-vault: record_discarded");
    if (binding && binding.vaultId !== row.vaultId) return this.forget(folder);
    await this.save((await this.rows()).map((item) => (item.folder === folder ? { ...item, folderId: "" } : item)));
    this.deps.publish?.({ kind: "vault", vaultId: row.vaultId, state: "error", error: "shared_not_connected" });
  }

  /** Demo pages in a synced vault would be uploaded to everyone in it. */
  async mayHaveDemo(folder: string): Promise<boolean> {
    try {
      if (await this.pendingFor(folder)) return false;
      return !(await findBindingFor((await loadBindings(this.deps.syncDir)).bindings, folder));
    } catch {
      return false;
    }
  }

  /** Link the open vault if it is a new shared one. False when it still isn't linked. */
  async finish(folder: string | null): Promise<boolean> {
    if (!folder) return true;
    const running = this.finishing.get(folder);
    if (running) return running;
    const work = this.link(folder).finally(() => this.finishing.delete(folder));
    this.finishing.set(folder, work);
    return work;
  }

  private async link(folder: string): Promise<boolean> {
    const roots = { vault: folder, syncDir: this.deps.syncDir, logKey: this.logKey };
    // The step a failure came from, for the log (#4agaezh5).
    let step = "discard";
    let vaultId: string | undefined;
    try {
      await this.discardReplaced(folder);
      step = "pending";
      vaultId = await this.pendingFor(folder);
    } catch (error) {
      // An unreadable record must not stop an ordinary vault from syncing.
      this.deps.log(stepLine(step, error, roots));
      return true;
    }
    if (!vaultId) return true;
    for (let attempt = 0; ; attempt += 1) {
      step = "preview";
      try {
        const binding = (await loadBindings(this.deps.syncDir)).bindings.find((item) => item.localFolder === folder);
        // Once the link saved its index, an ordinary round does the rest (spec/sync-manifest §9).
        if (!binding || !existsSync(join(this.deps.syncDir, binding.bindingId, "index.json"))) {
          const host = this.deps.host();
          if (!host) return false;
          this.deps.publish?.({ kind: "vault", vaultId, state: "pending" });
          // A new preview each time: a link that stopped halfway is planned again from what is there.
          const { execute } = await host.previewLinkFolder({ root: folder, vaultId, bindingId: binding?.bindingId ?? randomBytes(16).toString("base64url") });
          step = "execute";
          await execute();
        }
        step = "forget";
        await this.forget(folder);
        return true;
      } catch (error) {
        this.deps.log(stepLine(step, error, roots));
        const code = codeOf(error);
        // A file Windows held (Defender, an indexer, OneDrive) for longer than the engine's own retries.
        const wait = NOT_WRITABLE.has(code) ? LINK_RETRY_WAITS_MS[attempt] : undefined;
        if (wait !== undefined) {
          await this.sleep(wait);
          continue;
        }
        if (NOT_WRITABLE.has(code)) {
          this.deps.publish?.({ kind: "vault", vaultId, state: "error", error: "folder_not_writable", folder });
        } else {
          this.deps.publish?.({ kind: "vault", vaultId, state: "error", error: code });
        }
        return false;
      }
    }
  }

  /** Test seam: how a retry of the link waits. */
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}
