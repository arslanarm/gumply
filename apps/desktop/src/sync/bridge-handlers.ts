/**
 * C3 commands on the shared dev-only sync bridge. The renderer gets public
 * state and the one-time recovery words; keys and tokens stay in the main
 * process. Link commands are added by C5 on the same dispatcher.
 */
import { FOLDER_REPLACED } from "./engine/folder-id.js";
import { readLocalVaultName } from "./engine/vault-name.js";
import { randomBytes } from "node:crypto";
import type { SyncCommandHandler } from "../sync-bridge.js";
import type { LiveLeftReport } from "../sync-bridge-core.js";
import type { SyncSetup } from "./setup.js";
import type { SyncEngineHost } from "./engine-host.js";
import type { SyncState } from "./types.js";
import type { InviteListItem, ShareController } from "./share.js";
import type { SharedVaults } from "./shared-vaults.js";
import type { LiveBridge } from "@gumply/sync-engine/live/live-bridge";

/** #itkqkghg: how long `sync.live.open` waits for the open vault's live bridge setup. */
export const LIVE_BRIDGE_WAIT_MS = 30_000;
const LIVE_BRIDGE_TIMEOUT = Symbol("live_bridge_wait_timeout");

function bounded<T>(promise: Promise<T>, ms: number): Promise<T | typeof LIVE_BRIDGE_TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<typeof LIVE_BRIDGE_TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(LIVE_BRIDGE_TIMEOUT), ms);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

export function createC3Handlers(deps: { setup: SyncSetup; share?: () => Promise<ShareController>; publish: (state: SyncState) => void; host?: () => SyncEngineHost | null; currentRoot?: () => string | null; ensureHost?: () => void; signOutHost?: () => void; registerPreviewClear?: (clear: () => void) => void; onVaultOpened?: () => void; shared?: Pick<SharedVaults, "accept" | "location" | "choose" | "pendingFor"> & Partial<Pick<SharedVaults, "notConnected" | "downloadOf" | "download" | "openLocal" | "localFolder">>; resumeShared?: () => Promise<void>; live?: () => LiveBridge | null; /** #itkqkghg: the live bridge of the open vault, once its setup settles (null when it can't be live). */ liveReady?: () => Promise<LiveBridge | null>; liveFileId?: (path: string) => Promise<string | null>; liveReadOnly?: () => Promise<boolean> | boolean; liveEnabled?: () => boolean; liveLog?: (code: string) => void; bindingAtPath?: (root: string) => Promise<{ vaultId: string; role?: string; folderReplaced?: true } | undefined>; emailOf?: (accountId: string) => Promise<string | undefined> }): Record<string, SyncCommandHandler> {
  const state = async () => {
    const next = await deps.setup.state();
    deps.publish(next);
    return next;
  };

  const previews = new Map<string, { execute: () => Promise<void>; root: string; timer: NodeJS.Timeout }>();
  deps.registerPreviewClear?.(() => {
    for (const preview of previews.values()) clearTimeout(preview.timer);
    previews.clear();
  });
  const hostOrThrow = () => {
    const host = deps.host?.() ?? null;
    if (!host) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
    return host;
  };

  const share = async (): Promise<ShareController> => {
    if (!deps.share) throw Object.assign(new Error("sharing_unavailable"), { code: "sharing_unavailable" });
    return deps.share();
  };

  const shared = () => {
    if (!deps.shared) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
    return deps.shared;
  };
  /** The names last listed: the account's own vault is downloaded to a folder of that name. */
  let vaultNames = new Map<string, string>();
  const downloadTarget = async (args: unknown) => {
    const vaults = shared();
    const host = deps.host?.();
    if (!host || !vaults.downloadOf || !vaults.download) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
    const { vaultId } = args as { vaultId: string };
    return vaults.downloadOf({ ...(await host.vaultOwner(vaultId)), name: vaultNames.get(vaultId) });
  };
  let invites: InviteListItem[] = [];
  const listInvites = async () => (invites = await (await share()).list());
  const inviteById = async (inviteId: string): Promise<InviteListItem> => {
    const find = () => invites.find((row) => row.id === inviteId);
    const invite = find() ?? (await listInvites(), find());
    if (!invite) throw Object.assign(new Error("invite_not_found"), { code: "invite_not_found" });
    return invite;
  };

  const liveOrThrow = (): LiveBridge => {
    const live = deps.live?.() ?? null;
    if (!live) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
    return live;
  };
  const currentVaultId = async (): Promise<string | undefined> => {
    const root = deps.currentRoot?.();
    const host = deps.host?.();
    if (!root || !host) return undefined;
    return (await host.bindingFor(root).catch(() => undefined))?.vaultId;
  };

  return {
    "sync.live.open": async (args) => {
      // Safety switch: live editing is off until L-E2E passes; every page syncs normally.
      // Fail closed: a caller that doesn't wire the switch gets live editing off.
      if (!(deps.liveEnabled?.() ?? false)) throw Object.assign(new Error("not_live"), { code: "not_live" });
      // #itkqkghg: a page opened right after the vault is linked can reach this before main's live
      // bridge is built; wait for that setup (bounded) rather than failing the open as not_ready.
      let live = deps.live?.() ?? null;
      if (!live && deps.liveReady) {
        const ready = deps.liveReady().catch(() => null);
        const waited = await bounded(ready, LIVE_BRIDGE_WAIT_MS);
        if (waited === LIVE_BRIDGE_TIMEOUT) {
          deps.liveLog?.("live_bridge_wait_timeout");
          throw Object.assign(new Error("live_bridge_wait_timeout"), { code: "live_bridge_wait_timeout" });
        }
        live = waited;
      }
      if (!live) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
      // #itkqkghg: the vault may have switched while the bridge was being set up; never hand a
      // page of the current vault another vault's bridge (or a bridge with no vault).
      if (typeof live.vaultId !== "string" || live.vaultId !== (await currentVaultId())) {
        throw Object.assign(new Error("not_ready"), { code: "not_ready" });
      }
      const path = String((args as { path: string }).path);
      // Fail closed: an unknown, missing or erroring role is treated as read-only (never seeds).
      let readOnly = true;
      if (deps.liveReadOnly) {
        try {
          readOnly = await deps.liveReadOnly();
        } catch {
          readOnly = true;
        }
      }
      // After the role: a page held back from a reader's time is refused only once they may edit.
      const fileId = (await deps.liveFileId?.(path)) ?? null;
      if (!fileId) throw Object.assign(new Error("not_live"), { code: "not_live" });
      return live.open({ path, fileId, readOnly });
    },
    "sync.live.update": (args) => {
      const { path, bytes } = args as { path: string; bytes: string };
      liveOrThrow().update(path, bytes);
      return { ok: true };
    },
    "sync.live.awareness": (args) => {
      const { path, bytes } = args as { path: string; bytes: string };
      liveOrThrow().awareness(path, bytes);
      return { ok: true };
    },
    "sync.live.close": (args) => {
      const { path, left } = args as { path: string; left?: LiveLeftReport };
      liveOrThrow().close(path, left);
      return { ok: true };
    },
    // #n44wbb6y: the page's live codes (a give-up, a failed open) in main's log too. Validated as a code.
    "sync.live.log": (args) => {
      deps.liveLog?.((args as { code: string }).code);
      return { ok: true };
    },
    "sync.live.end": async (args) => {
      await liveOrThrow().end((args as { path: string }).path);
      return { ok: true };
    },
    "sync.share.lookup": async (args) => (await share()).lookup(String((args as { email?: unknown }).email)),
    "sync.share.invite": async (args) => {
      const { vaultId, accountId, role, codeConfirmed, qr } = args as { vaultId: string; accountId: string; role: "edit" | "read"; codeConfirmed: boolean; qr: string };
      return (await share()).invite({ vaultId, accountId, role, codeConfirmed, qr });
    },
    "sync.invites.list": () => listInvites(),
    "sync.invites.accept": async (args) => {
      const { inviteId, codeConfirmed, qr } = args as { inviteId: string; codeConfirmed: boolean; qr: string };
      // #tcue7arx: always a new local vault; the open one is never linked to it.
      return shared().accept(await share(), await inviteById(inviteId), { codeConfirmed, qr });
    },
    "sync.shared.folder": async (args) => shared().location(await inviteById((args as { inviteId: string }).inviteId)),
    "sync.shared.choose": async (args) => shared().choose(await inviteById((args as { inviteId: string }).inviteId)),
    "sync.shared.resume": async () => {
      const root = deps.currentRoot?.() ?? null;
      await deps.resumeShared?.();
      if (await shared().pendingFor(root)) throw Object.assign(new Error("not_linked"), { code: "not_linked" });
      return { ok: true };
    },
    "sync.invites.decline": async (args) => {
      await (await share()).decline((args as { inviteId: string }).inviteId);
      return { ok: true };
    },
    "sync.members.list": async (args) => (await share()).members((args as { vaultId: string }).vaultId),
    "sync.members.revoke": async (args) => {
      const { vaultId, inviteId } = args as { vaultId: string; inviteId: string };
      await (await share()).revoke(vaultId, inviteId);
      return { ok: true };
    },
    "sync.members.setRole": async (args) => {
      const { vaultId, accountId, role } = args as { vaultId: string; accountId: string; role: "edit" | "read" };
      await (await share()).setRole(vaultId, accountId, role);
      return { ok: true };
    },
    "sync.members.remove": async (args) => {
      const { vaultId, accountId } = args as { vaultId: string; accountId: string };
      await (await share()).remove(vaultId, accountId);
      return { ok: true };
    },
    "sync.members.leave": async (args) => {
      const vaultId = (args as { vaultId: string }).vaultId;
      await (await share()).leave(vaultId);
      // H2: this device stops with `left`. Another bound folder for the same
      // vault on this device reaches `removed` on its next round instead.
      const host = deps.host?.();
      const root = deps.currentRoot?.();
      const binding = host && root ? await host.bindingFor(root).catch(() => undefined) : undefined;
      if (host && binding?.vaultId === vaultId) await host.left(binding);
      return { ok: true };
    },
    "sync.vault.detect": async (args) => {
      const root = String((args as { root?: unknown }).root);
      if (root !== deps.currentRoot?.()) throw Object.assign(new Error("vault_not_open"), { code: "vault_not_open" });
      return hostOrThrow().detect(root);
    },
    "sync.vault.turnOn": async (args) => {
      const { root, confirmNotSynced } = args as { root: string; confirmNotSynced?: boolean };
      const result = await hostOrThrow().turnOnFolder(root, confirmNotSynced === true);
      deps.onVaultOpened?.();
      return result;
    },
    "sync.vault.previewLink": async (args) => {
      const { root, vaultId, confirmNotSynced } = args as { root: string; vaultId: string; confirmNotSynced?: boolean };
      const previewId = randomBytes(16).toString("base64url");
      const bindingId = randomBytes(16).toString("base64url");
      const { summary, files, sharing, readOnly, execute } = await hostOrThrow().previewLinkFolder({ root, vaultId, bindingId, ...(confirmNotSynced !== undefined ? { confirmNotSynced } : {}) });
      const timer = setTimeout(() => previews.delete(previewId), 10 * 60 * 1000);
      timer.unref?.();
      previews.set(previewId, { execute, root, timer });
      return { previewId, summary, files, ...(sharing ? { sharing } : {}), ...(readOnly ? { readOnly } : {}) };
    },
    // #e38iyzkh: the window names only the vault; the folder is chosen here, never sent.
    "sync.vault.place": async (args) => shared().location(await downloadTarget(args)),
    "sync.vault.choosePlace": async (args) => shared().choose(await downloadTarget(args)),
    "sync.vault.download": async (args) => {
      const target = await downloadTarget(args);
      return shared().download!(target);
    },
    "sync.vault.openLocal": async (args) => {
      const vaults = shared();
      if (!vaults.openLocal) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
      return vaults.openLocal((args as { vaultId: string }).vaultId);
    },
    "sync.vault.confirmLink": async (args) => {
      const { previewId } = args as { previewId: string };
      const preview = previews.get(previewId);
      if (!preview || preview.root !== deps.currentRoot?.()) throw Object.assign(new Error("preview_expired"), { code: "preview_expired" });
      const host = hostOrThrow();
      previews.delete(previewId);
      clearTimeout(preview.timer);
      await preview.execute();
      const binding = await host.bindingFor(preview.root).catch(() => undefined);
      if (binding) host.open(binding);
      deps.onVaultOpened?.();
      return { ok: true };
    },
    "sync.state": async () => {
      const account = await deps.setup.state();
      const email = account.accountId ? await deps.emailOf?.(account.accountId).catch(() => undefined) : undefined;
      const state = email ? { ...account, email } : account;
      // U8: the renderer needs the open vault's id for the sharing commands.
      const root = deps.currentRoot?.();
      const host = deps.host?.();
      const opening = await deps.shared?.pendingFor(root ?? null).catch(() => undefined);
      if (opening) {
        const known = host?.state?.(opening)?.state;
        return { ...state, vaultId: opening, state: known === "syncing" ? known : "pending", openingShared: true };
      }
      const binding = root && host ? await host.bindingFor(root).catch(() => undefined) : undefined;
      // Auth can fail before the host is built; the binding still exists on disk. Report it so
      // the dialog shows the vault as linked (with its sign-in state), never as "Upload/Link".
      const fallback = !binding && root ? await deps.bindingAtPath?.(root).catch(() => undefined) : undefined;
      if (!binding && !fallback) {
        const notConnected = await deps.shared?.notConnected?.(root ?? null).catch(() => false);
        return notConnected ? { ...state, sharedNotConnected: true } : state;
      }
      const vaultId = binding?.vaultId ?? fallback!.vaultId;
      const current = host?.state?.(vaultId);
      const noAccess = current?.state === "removed" || current?.state === "left";
      if (!noAccess && ((binding ?? fallback)?.folderReplaced || current?.error === FOLDER_REPLACED)) {
        return { ...state, vaultId, state: "error", error: FOLDER_REPLACED };
      }
      const vaultName = root && !(binding ?? fallback)?.folderReplaced ? await readLocalVaultName(root) : null;
      return {
        ...state,
        vaultId,
        ...(vaultName ? { vaultName } : {}),
        ...(current?.state ? { state: current.state } : fallback ? { state: "offline" } : {}),
        ...(current?.role ?? fallback?.role ? { role: current?.role ?? fallback!.role } : {}),
        ...(current?.notSynced ? { notSynced: current.notSynced } : {}),
        ...(current?.heldBack ? { heldBack: current.heldBack } : {}),
      };
    },
    "sync.retry": async () => {
      const state = await deps.setup.retry();
      deps.publish(state);
      return state;
    },
    "sync.signIn": async () => {
      const next = await deps.setup.signIn();
      deps.publish(next);
      if (next.phase === "ready") deps.ensureHost?.();
      return next;
    },
    "sync.signOut": async () => {
      const next = await deps.setup.signOut();
      deps.publish(next);
      if (next.phase === "signed-out") {
        for (const preview of previews.values()) clearTimeout(preview.timer);
        previews.clear();
        deps.signOutHost?.();
      }
      return next;
    },
    "sync.setup": async () => {
      const result = await deps.setup.setup();
      deps.publish(result.state);
      if (result.state.phase === "ready") deps.ensureHost?.();
      // The words are returned once, for the setup screen only; never published.
      return result;
    },
    "sync.confirmWords": async (args) => {
      const { words } = args as { words: [string, string] };
      const next = await deps.setup.confirmRecovery(words);
      deps.publish(next);
      if (next.phase === "ready") deps.ensureHost?.();
      return next;
    },
    "sync.recover": async (args) => {
      const { phrase } = args as { phrase: string };
      const next = await deps.setup.recoverWithWords(phrase);
      deps.publish(next);
      if (next.phase === "ready") deps.ensureHost?.();
      return next;
    },
    // #4zy8whbt: new recovery words on a ready device. Returned once, for the screen; never published.
    "sync.recovery.new": () => deps.setup.newRecovery(),
    "sync.recovery.confirm": async (args) => {
      const { words } = args as { words: [string, string] };
      const next = await deps.setup.confirmNewRecovery(words);
      deps.publish(next);
      return next;
    },
    "sync.recovery.cancel": async () => {
      deps.setup.cancelNewRecovery();
      return { ok: true };
    },
    "sync.listDevices": () => deps.setup.devices(),
    "sync.ensureDevice": async () => {
      const next = await deps.setup.ensureDeviceForAccount();
      deps.publish(next);
      if (next.phase === "ready") deps.ensureHost?.();
      return next;
    },
    "sync.revokeDevice": async (args) => {
      const { deviceId } = args as { deviceId: string };
      await deps.setup.revoke(deviceId);
      await state();
      return { ok: true };
    },
    "sync.notes.list": async () => {
      const host = deps.host?.() ?? null;
      const root = deps.currentRoot?.() ?? null;
      const binding = root && host ? await host.bindingFor(root) : undefined;
      return binding && host ? host.listNotes(binding) : [];
    },
    "sync.vault.list": async () => {
      const host = deps.host?.() ?? null;
      if (!host) return [];
      const vaults = await host.listVaults();
      vaultNames = new Map(vaults.flatMap((vault) => (vault.name ? [[vault.vaultId, vault.name] as const] : [])));
      return Promise.all(vaults.map(async (vault) => {
        const folder = await deps.shared?.localFolder?.(vault.vaultId).catch(() => null);
        return folder ? { ...vault, place: folder === deps.currentRoot?.() ? "open" : "here" } : vault;
      }));
    },
    "sync.brake.review": async () => {
      const root = deps.currentRoot?.() ?? null;
      const host = deps.host?.() ?? null;
      const binding = root && host ? await host.bindingFor(root) : undefined;
      return binding && host ? host.state(binding.vaultId) ?? null : null;
    },
    "sync.brake.continue": () => withBinding((host, binding) => host.continueBrake(binding)),
    "sync.brake.stop": () => withBinding((host, binding) => host.stop(binding)),
    "sync.resume": () => withBinding((host, binding) => host.resume(binding)),
    "sync.vault.rename": (args) => withBinding((host, binding) => host.renameVault(binding, (args as { name: string }).name)),
    "sync.heldBack.answer": (args) => withBinding((host, binding) => host.answerHeldBack(binding, args as { upload: boolean; files: string[] })),
    "sync.vault.turnOff": () => withBinding((host, binding) => host.turnOff(binding)),
  };

  async function withBinding(action: (host: SyncEngineHost, binding: NonNullable<Awaited<ReturnType<SyncEngineHost["bindingFor"]>>>) => Promise<void>): Promise<{ ok: true }> {
    const root = deps.currentRoot?.() ?? null;
    const host = deps.host?.() ?? null;
    const binding = root && host ? await host.bindingFor(root) : undefined;
    if (!binding || !host) throw Object.assign(new Error("not_ready"), { code: "not_ready" });
    await action(host, binding);
    return { ok: true };
  }
}
