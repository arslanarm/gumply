/** plan/sync-ux: Account, Vault settings and the sidebar's two lines each say only what is theirs. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { SyncAccountButton } from "../src/components/SyncAccountButton.js";
import { SyncDialog, useDesktopSync } from "../src/components/SyncDialog.js";
import { SyncStatus } from "../src/components/SyncStatus.js";
import { VaultSettings } from "../src/components/VaultSettings.js";
import { setLanguage } from "../src/i18n/index.js";
import { accountMark, deviceRemovedAfter, statusTone } from "../src/lib/sync-status-flow.js";
import { clearVaultSettingsRequest, requestVaultSettings, vaultSettingsRequested } from "../src/lib/vault-settings-request.js";
import { setupDom } from "./support/editor.js";

const mocks = vi.hoisted(() => ({
  answers: {} as Record<string, unknown>,
  errors: {} as Record<string, string>,
  calls: [] as Array<{ name: string; args?: unknown }>,
  listeners: new Set<(event: unknown) => void>(),
}));
vi.mock("../src/lib/sync-bridge.js", async (original) => ({
  ...(await original<typeof import("../src/lib/sync-bridge.js")>()),
  syncBridge: () => ({
    onState: (listener: (event: unknown) => void) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
  }),
  syncCommand: async (name: string, args?: unknown) => {
    mocks.calls.push({ name, args });
    if (mocks.errors[name]) throw Object.assign(new Error(name), { code: mocks.errors[name] });
    return mocks.answers[name] ?? null;
  },
}));

beforeAll(() => {
  setupDom();
  vi.stubGlobal("localStorage", window.localStorage);
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
async function render(element: ReturnType<typeof createElement>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(element));
  await settle();
  return container;
}
const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (id: string) => {
  await act(async () => get(id)!.click());
  await settle();
};
const emit = async (event: unknown) => {
  await act(async () => { for (const listener of [...mocks.listeners]) listener(event); });
  await settle();
};
/** React chose its input events before jsdom existed here, so the field's own handler is called. */
const type = (id: string, value: string) => act(async () => {
  const input = get(id)!;
  const props = (input as unknown as Record<string, { onChange: (event: unknown) => void }>)[Object.keys(input).find((key) => key.startsWith("__reactProps"))!]!;
  props.onChange({ target: { value } });
});
const named = (name: string) => mocks.calls.filter((call) => call.name === name);

beforeEach(() => {
  mocks.answers = {};
  mocks.errors = {};
  mocks.calls = [];
});
afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.body.replaceChildren();
  mocks.listeners.clear();
  await setLanguage("en");
});

const READY = { phase: "ready", accountId: "a", email: "ada@example.test", deviceName: "Laptop" };
const synced = (extra: Record<string, unknown> = {}) => {
  const state = { ...READY, vaultId: "v1", state: "idle", role: "owner", ...extra };
  mocks.answers["sync.state"] = state;
  return state;
};
const settings = (state: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  createElement(VaultSettings, {
    state: state as never, name: "Home notes", folder: "Home notes", path: "/vaults/Home notes", conflicts: 0,
    onConflicts: () => undefined, onOpenAccount: () => undefined, onRenamed: () => undefined, onClose: () => undefined, ...extra,
  });
const account = (state: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  createElement(SyncDialog, { state: state as never, onChange: () => undefined, onClose: () => undefined, onAddDevice: () => undefined, ...extra });
const invite = { id: "i1", vaultId: "v9", role: "edit", inviterEmail: "bob@example.test", code: { words: ["one", "two"], qr: "q" } };

describe("the avatar", () => {
  const button = (state: Record<string, unknown>, deviceRemoved = false, invites = 0) =>
    render(createElement(SyncAccountButton, { state: state as never, deviceRemoved, invites, onOpen: () => undefined }));
  for (const [name, state, removed, invites, mark, en, ru, badge] of [
    ["all fine", READY, false, 0, "none", "ada@example.test", "ada@example.test", null],
    ["no email known", { ...READY, email: undefined }, false, 0, "none", "Account", "Аккаунт", null],
    ["signed out", { phase: "signed-out" }, false, 0, "signed-out", "Sign in", "Войти", null],
    ["the session was ended", { phase: "signed-out", reason: "refresh_rejected" }, false, 0, "sign-in-again", "Sign in again", "Войдите снова", "!"],
    ["sign-in ran out", { ...READY, phase: "renew" }, false, 2, "sign-in-again", "Sign in again", "Войдите снова", "!"],
    ["this device was removed", READY, true, 2, "device-removed", "This device was removed", "Устройство удалено", "!"],
    ["not set up", { phase: "needs-setup" }, false, 0, "finish-setup", "Finish setting up sync", "Завершите настройку", "!"],
    ["one invitation", READY, false, 1, "invites", "ada@example.test1 invitation", "ada@example.test1 приглашение", ""],
    ["no connection", { ...READY, phase: "unreachable" }, false, 0, "none", "ada@example.test", "ada@example.test", null],
  ] as const) {
    it(name, async () => {
      for (const [language, text] of [["en", en], ["ru", ru]] as const) {
        await setLanguage(language);
        const container = await button(state, removed, invites);
        expect(get("sync-avatar")!.dataset.mark).toBe(mark);
        expect(container.querySelector(".sync-account-text")!.textContent).toBe(text);
        expect(get("sync-avatar-badge")?.textContent ?? null).toBe(badge);
        container.remove();
      }
    });
  }

  it("hears about a removed device from the vault, and forgets it once the vault syncs", () => {
    expect(deviceRemovedAfter({ kind: "vault", state: "error", error: "device_removed" }, false)).toBe(true);
    expect(deviceRemovedAfter({ kind: "vault", state: "error", error: "offline" }, true)).toBe(true);
    expect(deviceRemovedAfter({ kind: "link", phase: "linked" }, true)).toBe(true);
    expect(deviceRemovedAfter({ phase: "ready" }, true)).toBe(true);
    expect(deviceRemovedAfter({ kind: "vault", state: "idle" }, true)).toBe(false);
    expect(deviceRemovedAfter({ phase: "signed-out" }, true)).toBe(false);
    expect(accountMark({ phase: "awaiting-recovery-confirm" }, { invites: 1 })).toBe("finish-setup");
  });
});

describe("the vault's line", () => {
  const line = async () => {
    await render(createElement(SyncStatus, { name: "Home notes", onOpen: () => undefined }));
    return { text: get("sync-status")?.textContent, dot: get("sync-status")?.querySelector(".sync-dot")?.className };
  };
  it("stays while signed out and while the account needs setting up", async () => {
    for (const phase of ["signed-out", "needs-setup"]) {
      mocks.answers["sync.state"] = { phase };
      expect(await line()).toEqual({ text: "Home notes: Sync off", dot: "sync-dot is-off" });
      document.body.replaceChildren();
    }
  });
  it("leaves a removed device to the avatar", async () => {
    synced();
    await line();
    await emit({ kind: "vault", vaultId: "v1", state: "error", error: "device_removed" });
    expect(get("sync-status")!.textContent).toBe("Home notes: Not syncing");
  });
  it("has the hour and the minute, not the seconds", async () => {
    synced();
    mocks.answers["sync.brake.review"] = { state: "idle", vaultId: "v1", lastSyncedAt: "2026-12-08T10:07:33Z" };
    const { text } = await line();
    expect(text).toMatch(/^Home notes: Synced at \d\d:07( [AP]M)?$/);
  });
  it("gives every state its colour", () => {
    const tones = { idle: "ok", syncing: "working", pending: "working", offline: "attention", paused: "attention", brake: "attention", error: "attention", removed: "attention", left: "attention", off: "off" };
    for (const [state, tone] of Object.entries(tones)) expect(statusTone({ state }), state).toBe(tone);
    expect(statusTone({ state: "idle", phase: "renew" })).toBe("attention");
    expect(statusTone(null)).toBe("off");
  });
});

describe("Vault settings", () => {
  it("a synced vault shows its state and folder, and hides what is empty", async () => {
    await render(settings(synced()));
    expect(get("vault-settings")!.querySelector("h2")!.textContent).toBe("This vault: Home notes");
    expect(get("sync-vault-state")!.textContent).toBe("Synced");
    for (const id of ["sync-needs-look", "sync-vault-setup", "vault-settings-account", "sync-account", "sync-invitations", "sync-sign-out"]) expect(get(id), id).toBeNull();
    expect(get("vault-settings")!.querySelectorAll(".button-primary")).toHaveLength(0);
  });

  it("stopping asks first, and Cancel and Escape keep syncing", async () => {
    const closed = vi.fn();
    await render(settings(synced(), { onClose: closed }));
    await click("sync-vault-turn-off");
    expect(get("sync-turn-off-confirm")!.textContent).toContain("Home notes stops syncing on this computer. Your files stay here. Other devices and people are not affected.");
    await click("sync-turn-off-confirm-cancel");
    await click("sync-vault-turn-off");
    await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(get("sync-turn-off-confirm")).toBeNull();
    expect(named("sync.vault.turnOff")).toHaveLength(0);
    expect(closed).not.toHaveBeenCalled();
    await click("sync-vault-turn-off");
    await click("sync-turn-off-confirm-confirm");
    expect(named("sync.vault.turnOff")).toHaveLength(1);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("lists what needs a look, and Compare opens the copies", async () => {
    mocks.answers["sync.brake.review"] = { state: "idle", tooLarge: ["film.mov", "disk.iso"] };
    mocks.answers["sync.notes.list"] = [{ key: "k", path: "Plan.md", device: "Desktop" }];
    const compare = vi.fn();
    await render(settings(synced(), { conflicts: 1, onConflicts: compare }));
    expect(get("sync-two-versions")!.textContent).toContain("1 page has two versions");
    expect(get("sync-too-large")!.textContent).toContain("2 files are too large to sync");
    expect(get("sync-recent-notes")!.textContent).toContain("Plan.md · Desktop");
    await click("sync-compare");
    expect(compare).toHaveBeenCalledTimes(1);
  });

  it("a vault only on this computer: one main button, connecting is a link that goes to the list", async () => {
    mocks.answers["sync.state"] = READY;
    mocks.answers["sync.vault.list"] = [{ vaultId: "v2", readable: true, deviceName: "Desktop" }];
    await render(settings(READY));
    expect(get("vault-settings")!.textContent).toContain("Home notes is only on this computer.");
    expect([...get("vault-settings")!.querySelectorAll(".button-primary")].map((button) => button.textContent)).toEqual(["Sync this vault"]);
    for (const id of ["sync-vault-turn-off", "vault-settings-folder", "vault-settings-name"]) expect(get(id), id).toBeNull();
    await click("sync-vault-connect");
    expect(get("sync-vault-v2")).not.toBeNull();
    expect(get("sync-vault-start")).toBeNull();
    expect(named("sync.vault.turnOn")).toHaveLength(0);
  });

  it("connecting still stops at a folder another app syncs", async () => {
    mocks.answers["sync.state"] = READY;
    mocks.answers["sync.vault.detect"] = { tool: "dropbox", level: "warn" };
    await render(settings(READY));
    await click("sync-vault-connect");
    expect(get("sync-vault-warn")).not.toBeNull();
    expect(get("sync-vault-list")).toBeNull();
  });

  for (const [name, state, text] of [
    ["signed out", { phase: "signed-out" }, "Sign in to sync this vault"],
    ["not set up", { phase: "needs-setup" }, "Finish setting up sync"],
  ] as const) {
    it(`${name}: its button opens Account`, async () => {
      mocks.answers["sync.state"] = state;
      const opened = vi.fn();
      await render(settings(state, { onOpenAccount: opened }));
      expect(get("sync-vault-only-here")!.textContent).toContain("Home notes is only on this computer.");
      expect(get("sync-vault-start")).toBeNull();
      expect(get("vault-settings-account")!.textContent).toBe(text);
      await click("vault-settings-account");
      expect(opened).toHaveBeenCalledTimes(1);
    });
  }

  it("access removed: only Link again and Turn off, and no people", async () => {
    await render(settings(synced({ state: "removed", role: "edit" })));
    const buttons = [...get("vault-settings")!.querySelectorAll("[role=tabpanel] button")].map((button) => button.textContent);
    expect(buttons).toEqual(["Link again", "Turn off"]);
    await click("vault-settings-tab-people");
    expect(get("sync-share")).toBeNull();
    expect(get("vault-settings-no-people")!.textContent).toContain("You no longer have access");
    expect(named("sync.members.list")).toHaveLength(0);
  });

  it("paused: Resume is the main button", async () => {
    await render(settings(synced({ state: "paused" })));
    await click("vault-settings-resume");
    expect(named("sync.resume")).toHaveLength(1);
  });

  it("People: the owner invites, anyone else can only leave", async () => {
    const people = [
      { accountId: "a", role: "owner", state: "active", email: "ada@example.test" },
      { accountId: "b", role: "edit", state: "active", email: "bob@example.test" },
    ];
    mocks.answers["sync.members.list"] = people;
    const container = await render(settings(synced()));
    await click("vault-settings-tab-people");
    expect(get("sync-share")!.textContent).toContain("People here see everything in Home notes and nothing in your other vaults.");
    expect(get("sync-share-email")).not.toBeNull();
    expect(get("sync-members-leave")).toBeNull();
    container.remove();
    await render(settings(synced({ accountId: "b", role: "edit" })));
    await click("vault-settings-tab-people");
    expect(get("sync-share-email")).toBeNull();
    expect(get("sync-members-leave")!.textContent).toBe("Leave this vault…");
  });
});

describe("the vault's name", () => {
  const input = () => get("vault-settings-name-input") as HTMLInputElement;
  it("is sent trimmed, once, and only when it changed", async () => {
    const renamed = vi.fn();
    await render(settings(synced({ vaultName: "Home notes" }), { onRenamed: renamed }));
    expect(input().value).toBe("Home notes");
    expect(get("vault-settings-rename")).toBeNull();
    await type("vault-settings-name-input", "   ");
    expect(get("vault-settings-rename")).toBeNull();
    await type("vault-settings-name-input", "  Family  ");
    await click("vault-settings-rename");
    expect(named("sync.vault.rename").map((call) => call.args)).toEqual([{ name: "Family" }]);
    expect(renamed).toHaveBeenCalledTimes(1);
    expect(input().value).toBe("Family");
    expect(get("vault-settings-rename")).toBeNull();
  });

  it("without a name the folder is only a hint", async () => {
    await render(settings(synced()));
    expect([input().value, input().placeholder]).toEqual(["", "Home notes"]);
  });

  it("follows a rename made on another device, but never over an edit", async () => {
    let rename!: (vaultName: string) => void;
    const Host = () => {
      const [vaultName, set] = useState("Home notes");
      rename = set;
      return settings(synced({ vaultName }));
    };
    await render(createElement(Host));
    await act(async () => rename("Family"));
    expect(input().value).toBe("Family");
    await type("vault-settings-name-input", "Mine");
    await act(async () => rename("Theirs"));
    expect(input().value).toBe("Mine");
    expect(get("vault-settings-rename")).not.toBeNull();
  });

  it("a reader sees it and why it can't be changed", async () => {
    await render(settings(synced({ role: "read", vaultName: "Trip" })));
    expect(input().value).toBe("Trip");
    expect(input().disabled).toBe(true);
    expect(get("vault-settings")!.textContent).toContain("You can only read this vault, so you can't rename it.");
  });

  for (const [name, extra, shown] of [
    ["without a connection", { phase: "unreachable", state: "offline" }, true],
    ["when the sign-in ran out", { phase: "renew", state: "offline" }, false],
    ["without access", { state: "removed" }, false],
    ["in another folder at the vault's path", { state: "error", error: "folder_replaced" }, false],
  ] as const) {
    it(`${shown ? "is offered" : "isn't offered"} ${name}`, async () => {
      await render(settings(synced({ vaultName: "Trip", ...extra })));
      expect(get("sync-vault-linked")).not.toBeNull();
      expect(get("vault-settings-name") !== null).toBe(shown);
    });
  }

  it("a refusal is said, and the edit stays", async () => {
    mocks.errors["sync.vault.rename"] = "not_ready";
    await render(settings(synced({ vaultName: "Home notes" })));
    await type("vault-settings-name-input", "Family");
    await click("vault-settings-rename");
    expect(get("vault-settings-name-error")!.textContent).toBe("Something went wrong. Try again.");
    expect(input().value).toBe("Family");
  });
});

describe("Account", () => {
  it("holds nothing about the open vault, and no empty invitations", async () => {
    synced();
    mocks.answers["sync.listDevices"] = [
      { id: "d2", name: "Desktop", current: false, createdAt: "2026-12-03T10:00:00Z" },
      { id: "d1", name: "Laptop", current: true, createdAt: "2026-12-01T10:00:00Z" },
    ];
    await render(account(READY));
    expect(get("sync-dialog")!.querySelector("h2")!.textContent).toBe("Account");
    expect(get("sync-account")!.textContent).toBe("ada@example.test · Laptop");
    for (const id of ["sync-vault-linked", "sync-vault-setup", "sync-share", "sync-invitations", "sync-invites-empty"]) expect(get(id), id).toBeNull();
    const rows = [...document.querySelectorAll('[data-testid^="sync-device-d"]')].map((row) => row.textContent);
    expect(rows).toEqual(["Laptopthis device", "Desktopadded December 3Remove…"]);
  });

  it("never shows the account's internal id", async () => {
    await render(account({ phase: "ready", accountId: "0f7c-internal", deviceName: "Laptop" }));
    expect(get("sync-dialog")!.textContent).not.toContain("0f7c-internal");
    expect(get("sync-account")!.textContent).toBe("Account · Laptop");
  });

  it("an answered invitation leaves 'No invitations.', and the avatar hears the new count", async () => {
    mocks.answers["sync.invites.list"] = [invite];
    const counts: number[] = [];
    await render(account(READY, { onInvites: (count: number) => counts.push(count) }));
    expect(get("sync-invite-i1")!.textContent).toContain("bob@example.test invites you");
    await act(async () => get("sync-invite-i1")!.querySelector("button")!.click());
    mocks.answers["sync.invites.list"] = [];
    await click("sync-invite-decline");
    expect(get("sync-invites-empty")).not.toBeNull();
    expect(counts).toEqual([1, 0]);
  });

  it("says that this device was removed", async () => {
    await render(account(READY, { deviceRemoved: true }));
    expect(get("sync-device-removed")!.textContent).toContain("This device was removed from your account");
  });
});

describe("removing a device", () => {
  const DEVICES = [{ id: "d1", name: "Laptop", current: true, createdAt: "2026-12-01T10:00:00Z" }, { id: "d2", name: "Desktop", current: false, createdAt: "2026-12-03T10:00:00Z" }];
  const escape = () => act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

  it("asks first, and says it stops all vaults", async () => {
    mocks.answers["sync.listDevices"] = DEVICES;
    const closed = vi.fn();
    await render(account(READY, { onClose: closed }));
    await click("sync-revoke-d2");
    expect(named("sync.revokeDevice")).toHaveLength(0);
    expect(get("sync-revoke-confirm")!.textContent).toBe("Remove Desktop?Desktop will stop syncing all your vaults. Files already on it stay there.CancelRemove device");
    // Escape answers the question only.
    await escape();
    expect(get("sync-revoke-confirm")).toBeNull();
    expect(closed).not.toHaveBeenCalled();
    await click("sync-revoke-d2");
    await click("sync-revoke-confirm-cancel");
    expect(named("sync.revokeDevice")).toHaveLength(0);
    await click("sync-revoke-d2");
    await click("sync-revoke-confirm-confirm");
    expect(named("sync.revokeDevice")).toEqual([{ name: "sync.revokeDevice", args: { deviceId: "d2" } }]);
    expect(get("sync-revoke-confirm")).toBeNull();
    await escape();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("asks in Russian too", async () => {
    await setLanguage("ru");
    mocks.answers["sync.listDevices"] = DEVICES;
    await render(account(READY));
    await click("sync-revoke-d2");
    expect(get("sync-revoke-confirm")!.textContent).not.toMatch(/settings\.|Remove|Cancel/);
  });
});

describe("your synced vaults", () => {
  const HOME = { vaultId: "v1", readable: true, name: "Home notes", fileCount: 3, own: true, place: "open" };
  const WORK = { vaultId: "v2", readable: true, name: "Work", fileCount: 5, own: true, place: "here" };
  const TRIP = { vaultId: "v3", readable: true, name: "Trip", fileCount: 2, own: false, ownerEmail: "bob@example.test" };
  const OLD = { vaultId: "v4", readable: true, deviceName: "Desktop", createdAt: "2026-12-03T10:00:00Z", fileCount: 1, own: true };
  const LOCKED = { vaultId: "v5", readable: false, own: false };
  const rows = () => [...document.querySelectorAll('[data-testid^="sync-your-vault-v"]')].map((row) => row.textContent);
  const list = async (...vaults: unknown[]) => {
    mocks.answers["sync.vault.list"] = vaults;
    await render(account(READY));
  };

  it("says where each one is and whose, and offers only what can be done", async () => {
    await list(HOME, WORK, TRIP, OLD, LOCKED);
    expect(rows()).toEqual([
      "Home notesOpen now",
      "WorkOn this computerOpen",
      "TripNot on this computer · Shared by bob@example.testDownload…",
      expect.stringMatching(/^Created on Desktop, .*Not on this computerDownload…$/),
      "Can't be read on this deviceNot on this computer · Shared with you",
    ]);
    expect(get("sync-your-vault-download-v3")!.getAttribute("aria-label")).toBe("Download Trip…");
  });

  it("is in Russian in the Russian app", async () => {
    await setLanguage("ru");
    await list(HOME, WORK, TRIP, LOCKED);
    expect(rows()).toEqual([
      "Home notesСейчас открыто",
      "WorkЕсть на этом компьютереОткрыть",
      "TripНет на этом компьютере · Доступ от bob@example.testСкачать…",
      "Не удаётся прочитать на этом устройствеНет на этом компьютере · С вами поделились",
    ]);
    await click("sync-your-vault-download-v3");
    expect(get("sync-your-vaults")!.textContent).not.toMatch(/settings\.|Download|Choose|Cancel/);
  });

  it("is not there without vaults, and can be asked for again when it failed", async () => {
    await list();
    expect(get("sync-your-vaults")).toBeNull();
    document.body.replaceChildren();
    mocks.errors["sync.vault.list"] = "failed";
    await render(account(READY));
    expect(get("sync-your-vaults")!.textContent).toContain("Couldn't load your vaults.");
    delete mocks.errors["sync.vault.list"];
    mocks.answers["sync.vault.list"] = [HOME];
    await click("sync-your-vaults-retry");
    expect(rows()).toEqual(["Home notesOpen now"]);
  });

  it("the browser app's dialog doesn't have it", async () => {
    mocks.answers["sync.vault.list"] = [HOME];
    await render(account(READY, { withVault: true }));
    expect(get("sync-your-vaults")).toBeNull();
  });

  it("Open names the vault only", async () => {
    await list(HOME, WORK);
    await click("sync-your-vault-open-v2");
    expect(named("sync.vault.openLocal")).toEqual([{ name: "sync.vault.openLocal", args: { vaultId: "v2" } }]);
  });

  it("Download… shows the place first, and only its button downloads", async () => {
    mocks.answers["sync.vault.place"] = { folder: "/docs/Trip" };
    mocks.answers["sync.vault.choosePlace"] = { folder: "/other/Trip" };
    mocks.answers["sync.vault.download"] = { vaultId: "v3", opened: false };
    await list(TRIP);
    await click("sync-your-vault-download-v3");
    expect(get("sync-download")!.textContent).toContain("This makes a new vault in its own folder. Your other vaults stay as they are.");
    expect(get("sync-download-folder")!.textContent).toBe("/docs/Trip");
    await click("sync-download-choose-folder");
    expect(get("sync-download-folder")!.textContent).toBe("/other/Trip");
    expect(named("sync.vault.download")).toHaveLength(0);
    await click("sync-download-confirm");
    expect(named("sync.vault.download")).toEqual([{ name: "sync.vault.download", args: { vaultId: "v3" } }]);
    expect(get("sync-download")).toBeNull();
    expect(get("sync-your-vaults-notice")!.textContent).toContain("Open it from the vault rail");
  });

  it("without a place, one has to be chosen", async () => {
    mocks.answers["sync.vault.place"] = { folder: null };
    await list(TRIP);
    await click("sync-your-vault-download-v3");
    expect((get("sync-download-confirm") as HTMLButtonElement).disabled).toBe(true);
    expect((get("sync-download-choose-folder") as HTMLButtonElement).disabled).toBe(false);
  });

  it("a refused place is said and asked for again once", async () => {
    mocks.answers["sync.vault.place"] = { folder: "/docs/Trip" };
    mocks.errors["sync.vault.download"] = "folder_not_writable";
    await list(TRIP);
    await click("sync-your-vault-download-v3");
    await click("sync-download-confirm");
    await settle();
    expect(get("sync-your-vaults-error")!.textContent).toBe("Gumply can't write to that folder. Choose a different one.");
    expect(named("sync.vault.place")).toHaveLength(2);
    expect(get("sync-download")).not.toBeNull();
  });

  it("access lost since the list: says so and lists again", async () => {
    mocks.errors["sync.vault.place"] = "vault_not_found";
    await list(TRIP);
    mocks.answers["sync.vault.list"] = [];
    await click("sync-your-vault-download-v3");
    await settle();
    expect(get("sync-your-vaults-error")!.textContent).toContain("You no longer have access");
    expect(get("sync-download")).toBeNull();
    expect(rows()).toEqual([]);
  });
});

describe("the account's email", () => {
  const Probe = () => {
    const [state, set] = useDesktopSync(true);
    const [, again] = useState(0);
    return createElement("button", { "data-testid": "probe", onClick: () => { set({ phase: "ready", accountId: "b" }); again(1); } }, JSON.stringify(state));
  };
  const state = () => JSON.parse(get("probe")!.textContent!) as Record<string, unknown>;

  it("is looked up once in the open vault's people, and survives events without it", async () => {
    mocks.answers["sync.state"] = { phase: "ready", accountId: "a", vaultId: "v1" };
    mocks.answers["sync.members.list"] = [{ accountId: "a", email: "ada@example.test" }];
    await render(createElement(Probe));
    mocks.answers["sync.state"] = { phase: "ready", accountId: "a", vaultId: "v1", email: "ada@example.test", vaultName: "Home" };
    await emit({ phase: "ready", accountId: "a", vaultId: "v1" });
    expect(named("sync.members.list")).toHaveLength(1);
    await emit({ phase: "renew", accountId: "a" });
    expect(named("sync.members.list")).toHaveLength(1);
    await click("probe");
    expect(state()).toEqual({ phase: "ready", accountId: "b" });
  });

  it("is looked up when sync is turned on after the window opened", async () => {
    mocks.answers["sync.state"] = { phase: "ready", accountId: "a" };
    mocks.answers["sync.members.list"] = [{ accountId: "a", email: "ada@example.test" }];
    await render(createElement(Probe));
    expect(named("sync.members.list")).toHaveLength(0);
    mocks.answers["sync.state"] = { phase: "ready", accountId: "a", vaultId: "v1", email: "ada@example.test" };
    await emit({ kind: "vault", vaultId: "v1", state: "syncing" });
    expect(state()).not.toHaveProperty("vaultId");
    await emit({ kind: "vault", vaultId: "v1", state: "idle" });
    expect(state()).toMatchObject({ vaultId: "v1", email: "ada@example.test" });
    // Later rounds of the same vault ask nothing more.
    const asked = named("sync.state").length;
    await emit({ kind: "vault", vaultId: "v1", state: "idle" });
    expect(named("sync.state")).toHaveLength(asked);
  });

  it("is kept for the same account only", async () => {
    mocks.answers["sync.state"] = { phase: "ready", accountId: "a", vaultId: "v1", email: "ada@example.test", vaultName: "Home" };
    await render(createElement(Probe));
    expect(named("sync.members.list")).toHaveLength(0);
    await emit({ phase: "renew", accountId: "a" });
    expect(state()).toEqual({ phase: "renew", accountId: "a", email: "ada@example.test", vaultName: "Home" });
    await emit({ phase: "signed-out" });
    expect(state()).toEqual({ phase: "signed-out", vaultName: "Home" });
  });
});

describe("the open vault's name in the app's state", () => {
  it("follows the vault's events: a new one, none, and no news", async () => {
    const Probe = () => createElement("i", { "data-testid": "probe" }, String(useDesktopSync(true)[0]?.vaultName));
    const shown = () => get("probe")!.textContent;
    synced({ vaultName: "Home" });
    await render(createElement(Probe));
    await emit({ kind: "vault", vaultId: "v1", state: "syncing" });
    expect(shown()).toBe("Home");
    await emit({ kind: "vault", vaultId: "v1", state: "idle", vaultName: "Family" });
    expect(shown()).toBe("Family");
    // Signing out leaves the folder and its name.
    await emit({ phase: "signed-out" });
    expect(shown()).toBe("Family");
    // Signed in again: the first round reads the whole state once more.
    synced({ vaultName: "Family" });
    await emit({ kind: "vault", vaultId: "v1", state: "idle" });
    await emit({ kind: "vault", vaultId: "v1", state: "idle", vaultName: null });
    expect(shown()).toBe("undefined");
    await emit({ kind: "vault", vaultId: "v1", state: "idle", vaultName: "Family" });
    mocks.answers["sync.state"] = READY;
    await emit({ kind: "vault", vaultId: "v1", state: "off" });
    expect(shown()).toBe("undefined");
  });
});

describe("Vault settings… on a vault that isn't open", () => {
  it("is remembered for that vault only, and once", () => {
    requestVaultSettings("/vaults/Work/");
    expect(vaultSettingsRequested("/vaults/Home")).toBe(false);
    expect(vaultSettingsRequested(null)).toBe(false);
    expect(vaultSettingsRequested("/vaults/Work")).toBe(true);
    clearVaultSettingsRequest();
    expect(vaultSettingsRequested("/vaults/Work")).toBe(false);
  });
});

describe("no English in the Russian UI", () => {
  /** What may be Latin: names, emails, paths, and the product. */
  const foreign = (text: string) =>
    (text.replace(/[\w.]+@[\w.]+/g, "").replace(/\/vaults\/Home notes|Home notes|Gumply Sync|Gumply|Laptop|Desktop|Plan\.md|film\.mov|one two/g, "").match(/[A-Za-z]{2,}/g) ?? []);
  it("in either dialog or the sidebar, in every state", async () => {
    await setLanguage("ru");
    mocks.answers["sync.invites.list"] = [invite];
    mocks.answers["sync.brake.review"] = { tooLarge: ["film.mov"] };
    mocks.answers["sync.notes.list"] = [{ key: "k", path: "Plan.md", device: "Desktop" }];
    mocks.answers["sync.listDevices"] = [{ id: "d1", name: "Laptop", current: true, createdAt: "" }, { id: "d2", name: "Desktop", current: false, createdAt: "2026-12-03T10:00:00Z" }];
    mocks.answers["sync.members.list"] = [{ accountId: "a", role: "owner", state: "active", email: "ada@example.test" }, { accountId: "b", role: "edit", state: "active", email: "b@example.test" }, { accountId: "c", role: "read", state: "pending", inviteId: "i", email: "c@example.test" }];
    const vaults = ["idle", "syncing", "offline", "paused", "brake", "removed", "left", undefined];
    for (const phase of ["ready", "renew", "signed-out", "needs-setup", "unreachable", "needs-recovery", "awaiting-recovery-confirm"]) {
      for (const vault of vaults) {
        const state = { ...READY, phase, ...(vault ? { vaultId: "v1", state: vault, role: "owner" } : {}) };
        mocks.answers["sync.state"] = state;
        const container = await render(settings(state, { conflicts: 2 }));
        const texts = [container.textContent!];
        await click("vault-settings-tab-people");
        texts.push(container.textContent!);
        container.remove();
        const other = await render(createElement("div", {}, account(state), createElement(SyncStatus, { name: "Home notes", onOpen: () => undefined }), createElement(SyncAccountButton, { state: state as never, deviceRemoved: false, invites: 2, onOpen: () => undefined })));
        const review = other.querySelector<HTMLElement>('[data-testid="sync-invite-i1"] button');
        if (review) await act(async () => review.click());
        texts.push(other.textContent!);
        other.remove();
        expect(texts.flatMap(foreign), `${phase}/${vault}`).toEqual([]);
      }
    }
    // #dfnytm9t: 56 states, each rendering both dialogs and the sidebar: ~1.7 s quiet, past the 5 s
    // default while another full run shares the machine.
  }, 60_000);
});
