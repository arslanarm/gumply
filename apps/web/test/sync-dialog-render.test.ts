/**
 * Render the Sync dialog and the Members list in jsdom: a linked vault must never offer
 * Upload/Link, including while sign-in is being renewed.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { SyncDialog } from "../src/components/SyncDialog.js";
import { SyncStatus } from "../src/components/SyncStatus.js";
import { SyncHeldBack } from "../src/components/SyncHeldBack.js";
import { SyncPeople } from "../src/components/SyncPeople.js";
import { VaultSettings } from "../src/components/VaultSettings.js";
import { setupDom } from "./support/editor.js";
import { setLanguage } from "../src/i18n/index.js";
const mocks = vi.hoisted(() => ({
  state: { current: {} as Record<string, unknown> },
  members: [] as Array<Record<string, unknown>>,
  vaults: [] as Array<Record<string, unknown>>,
  linkError: null as string | null,
  sharing: null as { owner: string | null; files: string[] } | null,
  readOnly: null as { files: string[] } | null,
  answers: [] as unknown[],
  brake: null as Record<string, unknown> | null,
  listeners: new Set<(event: unknown) => void>(),
  recovered: [] as unknown[],
  renewCalls: [] as unknown[],
  renewError: null as string | null,
  recoverError: null as string | null,
}));

vi.mock("../src/lib/sync-bridge.js", async (original) => ({
  isAccountSyncState: (await original<typeof import("../src/lib/sync-bridge.js")>()).isAccountSyncState,
  syncBridge: () => ({
    onState: (listener: (event: unknown) => void) => {
      mocks.listeners.add(listener);
      return () => mocks.listeners.delete(listener);
    },
    command: async () => ({}),
  }),
  syncCommand: async (name: string, args?: unknown) => {
    if (name === "sync.heldBack.answer") { mocks.answers.push(args); return { ok: true }; }
    if (name === "sync.state") return mocks.state.current;
    if (name === "sync.members.list") return mocks.members;
    if (name === "sync.listDevices" || name === "sync.invites.list" || name === "sync.notes.list") return [];
    if (name === "sync.vault.list") return mocks.vaults;
    if (name === "sync.vault.detect") return null;
    if (name === "sync.vault.turnOn" && mocks.linkError) throw Object.assign(new Error(mocks.linkError), { code: mocks.linkError });
    if (name === "sync.vault.previewLink" && mocks.linkError) throw Object.assign(new Error(mocks.linkError), { code: mocks.linkError });
    if (name === "sync.vault.previewLink") return { previewId: "p1", summary: "2 the same, 2 will upload", files: ["Mine.md", "Theirs.md"], ...(mocks.sharing ? { sharing: mocks.sharing } : {}), ...(mocks.readOnly ? { readOnly: mocks.readOnly } : {}) };
    if (name === "sync.brake.review") return mocks.brake;
    if (name === "sync.recovery.new") { mocks.renewCalls.push("new"); return { words: ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima"], confirmIndices: [3, 9] }; }
    if (name === "sync.recovery.cancel") { mocks.renewCalls.push("cancel"); return { ok: true }; }
    if (name === "sync.recovery.confirm") {
      mocks.renewCalls.push(args);
      if (mocks.renewError) throw Object.assign(new Error(mocks.renewError), { code: mocks.renewError });
      return { phase: "ready", accountId: "a" };
    }
    if (name === "sync.recover") {
      mocks.recovered.push(args);
      if (mocks.recoverError) throw Object.assign(new Error(mocks.recoverError), { code: mocks.recoverError });
      return { phase: "ready", accountId: "a" };
    }
    return {};
  },
}));

beforeAll(() => setupDom());
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function render(element: ReturnType<typeof createElement>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { container, root };
}

afterEach(async () => {
  document.body.replaceChildren();
  mocks.vaults = [];
  mocks.brake = null;
  mocks.linkError = null;
  mocks.sharing = null;
  mocks.readOnly = null;
  mocks.answers = [];
  mocks.recovered = [];
  mocks.renewCalls = [];
  mocks.renewError = null;
  mocks.recoverError = null;
  mocks.listeners.clear();
  await setLanguage("en");
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const emit = async (event: unknown) => {
  await act(async () => { for (const listener of [...mocks.listeners]) listener(event); });
  await settle();
};
const dialog = (state: Record<string, unknown>) =>
  createElement(VaultSettings, {
    state: state as never, name: "Home notes", folder: "Home notes", path: "/vaults/Home notes", conflicts: 0,
    onConflicts: () => undefined, onOpenAccount: () => undefined, onRenamed: () => undefined, onClose: () => undefined,
  });
const get = (container: HTMLElement, id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

const browserDialog = (state: Record<string, unknown>) =>
  createElement(SyncDialog, { state: state as never, onChange: () => undefined, onClose: () => undefined, withVault: true });

describe("the browser's one dialog: a linked vault never offers Upload/Link", () => {
  it("shows the linked vault in ready instead of the setup buttons", async () => {
    mocks.state.current = { phase: "ready", accountId: "a", state: "idle", vaultId: "v1", role: "owner" };
    const { container, root } = await render(browserDialog({ phase: "ready", accountId: "a" }));
    expect(container.querySelector('[data-testid="sync-vault-linked"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sync-vault-start"]')).toBeNull();
    expect(container.querySelector('[data-testid="sync-vault-new"]')).toBeNull();
    expect(container.querySelector('[data-testid="sync-vault-link"]')).toBeNull();
    await act(async () => root.unmount());
  });

  it("keeps the vault linked while sign-in is renewed", async () => {
    mocks.state.current = { phase: "renew", accountId: "a", state: "offline", vaultId: "v1", role: "owner" };
    const { container, root } = await render(browserDialog({ phase: "renew", accountId: "a" }));
    expect(container.querySelector('[data-testid="sync-sign-in-again"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sync-vault-linked"]')).not.toBeNull();
    expect(get(container, "sync-vault-state")?.textContent).toBe("Sign in again to sync");
    expect(container.querySelector('[data-testid="sync-vault-start"]')).toBeNull();
    await act(async () => root.unmount());
  });
});

describe("SyncDialog: another folder took the synced one's place (#abdpia7m)", () => {
  for (const [from, start, event] of [
    ["sync.state", { state: "error", error: "folder_replaced" }, null],
    ["a round", { state: "syncing" }, { kind: "vault", vaultId: "v1", state: "error", error: "folder_replaced" }],
  ] as const) {
    it(`says so and offers only Link again, which opens the preview (from ${from})`, async () => {
      mocks.state.current = { phase: "ready", accountId: "a", vaultId: "v1", ...start };
      mocks.vaults = [{ vaultId: "v1", readable: true }];
      const { container, root } = await render(dialog({ phase: "ready", accountId: "a" }));
      if (event) await emit(event);
      expect(get(container, "sync-vault-state")?.textContent).toBe("This isn't the folder that was synced");
      expect(get(container, "sync-folder-replaced")?.textContent).toContain("Nothing has been uploaded or changed");
      expect(get(container, "sync-vault-start")).toBeNull();
      await act(async () => get(container, "sync-folder-link-again")!.click());
      await settle();
      expect(get(container, "sync-vault-preview")).not.toBeNull();
      await emit({ kind: "vault", vaultId: "v1", state: "idle" });
      expect(get(container, "sync-folder-replaced")).toBeNull();
      await act(async () => root.unmount());
    });
  }

  it("the sidebar names it as well", async () => {
    mocks.state.current = { phase: "ready", accountId: "a", vaultId: "v1", state: "error", error: "folder_replaced" };
    mocks.brake = { state: "error", error: "folder_replaced", vaultId: "v1" };
    const { container, root } = await render(createElement(SyncStatus, { onOpen: () => undefined }));
    expect(get(container, "sync-status")?.textContent).toBe("This isn't the folder that was synced");
    await act(async () => root.unmount());
  });
});

describe("People: each row says who it is and what they may do", () => {
  for (const [language, owner, invited] of [
    ["en", ["owner@example.com (you)", "Owner"], ["invited@example.com", "Invited · Can edit"]],
    ["ru", ["owner@example.com (вы)", "Владелец"], ["invited@example.com", "Приглашение · Может редактировать"]],
  ] as const) {
    it(`on two lines (${language})`, async () => {
      await setLanguage(language);
      mocks.members = [
        { accountId: "owner-account", role: "owner", state: "active", email: "owner@example.com" },
        { accountId: "invited", role: "edit", state: "pending", email: "invited@example.com" },
      ];
      const { container, root } = await render(createElement(SyncPeople, { vaultId: "v1", accountId: "owner-account", name: "Home notes" }));
      for (const [id, [who, role]] of [["owner-account", owner], ["invited", invited]] as const) {
        const row = get(container, `sync-member-${id}`)!.firstElementChild!;
        expect(row.querySelector(".sync-row-note")?.textContent).toBe(role);
        expect(row.textContent).toBe(`${who}${role}`);
      }
      await act(async () => root.unmount());
    });
  }
});

describe("the status says what is true, in the dialog and in the sidebar", () => {
  const cases = [
    { name: "synced", phase: "ready", state: "idle", en: "Synced", ru: "Синхронизировано" },
    { name: "sign-in needs renewing", phase: "renew", state: "offline", en: "Sign in again to sync", ru: "Войдите снова, чтобы продолжить синхронизацию", vaultEn: "Not syncing", vaultRu: "Не синхронизируется" },
    { name: "removed", phase: "ready", state: "removed", en: "You no longer have access", ru: "У вас больше нет доступа" },
    { name: "left", phase: "ready", state: "left", en: "You no longer have access", ru: "У вас больше нет доступа" },
    { name: "offline", phase: "ready", state: "offline", en: "Offline", ru: "Нет соединения" },
  ] as const;
  for (const language of ["en", "ru"] as const) {
    for (const item of cases) {
      it(`${item.name} (${language})`, async () => {
        await setLanguage(language);
        mocks.state.current = { phase: item.phase, accountId: "a", vaultId: "v1", state: item.state, role: "edit" };
        const shown = await render(dialog({ phase: item.phase, accountId: "a" }));
        // With the avatar on screen the account's problem is said there, not on the vault (§2 of the plan).
        const beside = ("vaultEn" in item ? { en: item.vaultEn, ru: item.vaultRu } : item)[language];
        expect(get(shown.container, "sync-vault-state")?.textContent).toBe(beside);
        const named = await render(createElement(SyncStatus, { name: "Home notes", onOpen: () => undefined }));
        expect(get(named.container, "sync-status")?.textContent).toBe(`Home notes: ${beside}`);
        await act(async () => named.root.unmount());
        const sidebar = await render(createElement(SyncStatus, { onOpen: () => undefined }));
        expect(get(sidebar.container, "sync-status")?.textContent).toBe(item[language]);
        await act(async () => { shown.root.unmount(); sidebar.root.unmount(); });
      });
    }
  }

  it("follows a removal that happens while the sidebar is open", async () => {
    mocks.state.current = { phase: "ready", accountId: "a", vaultId: "v1", state: "idle" };
    mocks.brake = { vaultId: "v1", state: "idle" };
    const { container, root } = await render(createElement(SyncStatus, { onOpen: () => undefined }));
    expect(get(container, "sync-status")?.textContent).toBe("Synced");
    await emit({ kind: "vault", vaultId: "v1", state: "removed", error: "removed" });
    expect(get(container, "sync-status")?.textContent).toBe("You no longer have access");
    await act(async () => root.unmount());
  });

  it("stays in the sidebar while this device adds another one (#4h7in88q)", async () => {
    mocks.state.current = { phase: "ready", accountId: "a", vaultId: "v1", state: "idle" };
    mocks.brake = { vaultId: "v1", state: "idle" };
    const { container, root } = await render(createElement(SyncStatus, { onOpen: () => undefined }));
    for (const phase of ["commit", "code", "payload", "failed", "linked"]) {
      await emit({ kind: "link", phase, deviceName: "Laptop" });
      expect(get(container, "sync-status")?.textContent, phase).toBe("Synced");
    }
    await emit({ phase: "signed-out" });
    expect(get(container, "sync-status")).toBeNull();
    await act(async () => root.unmount());
  });

  it("appears on the new device once it is added (#4h7in88q)", async () => {
    mocks.state.current = { phase: "needs-setup" };
    const { container, root } = await render(createElement(SyncStatus, { onOpen: () => undefined }));
    await emit({ kind: "link", phase: "payload" });
    expect(get(container, "sync-status")).toBeNull();
    mocks.state.current = { phase: "ready", accountId: "a" };
    await emit({ kind: "link", phase: "linked" });
    expect(get(container, "sync-status")?.textContent).toBe("Sync off");
    await emit({ kind: "vault", vaultId: "v1", state: "idle" });
    expect(get(container, "sync-status")?.textContent).toBe("Synced");
    await act(async () => root.unmount());
  });

  it("a vault linked on disk that has no state yet is not called synced", async () => {
    mocks.state.current = { phase: "ready", accountId: "a", vaultId: "v1" };
    const { container, root } = await render(dialog({ phase: "ready", accountId: "a", vaultId: "v1" }));
    expect(get(container, "sync-vault-state")?.textContent).toBe("Syncing…");
    await act(async () => root.unmount());
  });

  it("renew → ready in one open dialog", async () => {
    mocks.state.current = { phase: "renew", accountId: "a", vaultId: "v1", state: "offline", role: "owner" };
    const { container, root } = await render(dialog({ phase: "renew", accountId: "a" }));
    expect(get(container, "sync-vault-state")?.textContent).toBe("Not syncing");
    expect(get(container, "vault-settings-account")?.textContent).toBe("Sign in again…");
    await act(async () => { root.render(dialog({ phase: "ready", accountId: "a" })); });
    await emit({ kind: "vault", vaultId: "v1", state: "idle", role: "owner" });
    expect(get(container, "vault-settings-account")).toBeNull();
    expect(get(container, "sync-vault-state")?.textContent).toBe("Synced");
    expect(get(container, "sync-vault-turn-off")).not.toBeNull();
    expect(get(container, "sync-vault-start")).toBeNull();
    await act(async () => root.unmount());
  });
});

describe("a linked vault keeps its lists, and a lost one can be linked again", () => {
  it("shows too-large files and upload progress without Upload or Link", async () => {
    mocks.state.current = { phase: "ready", accountId: "a", vaultId: "v1", state: "idle" };
    mocks.brake = { state: "idle", tooLarge: ["huge.bin"] };
    const { container, root } = await render(dialog({ phase: "ready", accountId: "a" }));
    expect(get(container, "sync-too-large")).not.toBeNull();
    expect(get(container, "sync-vault-start")).toBeNull();
    await act(async () => root.unmount());
  });

  for (const state of ["removed", "left"]) {
    it(`${state}: Link again opens the preview of that vault`, async () => {
      mocks.state.current = { phase: "ready", accountId: "a", vaultId: "v1", state, role: "edit" };
      mocks.vaults = [{ vaultId: "v1", readable: true, deviceName: "Laptop" }];
      const { container, root } = await render(dialog({ phase: "ready", accountId: "a" }));
      expect(get(container, "sync-removed")).not.toBeNull();
      // One Turn off, in the banner. Upload and other vaults are refused until it is pressed.
      expect(get(container, "sync-vault-turn-off")).toBeNull();
      expect(get(container, "sync-removed-turn-off")).not.toBeNull();
      for (const id of ["sync-vault-start", "sync-vault-new", "sync-vault-link"]) expect(get(container, id)).toBeNull();
      await act(async () => { get(container, "sync-removed-link-again")!.click(); });
      await settle();
      expect(get(container, "sync-vault-preview")?.textContent).toContain("2 the same");
      await emit({ kind: "vault", vaultId: "v1", state: "idle", role: "edit" });
      expect(get(container, "sync-vault-preview")).toBeNull();
      expect(get(container, "sync-vault-state")?.textContent).toBe("Synced");
      await act(async () => root.unmount());
    });
  }
});

describe("linking a folder that is still connected to another vault", () => {
  for (const [language, words] of [["en", "Press “Turn off” above first"], ["ru", "Сначала нажмите «Отключить» выше"]] as const) {
    it(`says what to do first (${language})`, async () => {
      await setLanguage(language);
      mocks.state.current = { phase: "ready", accountId: "a", vaultId: "v1", state: "removed", role: "edit" };
      mocks.vaults = [{ vaultId: "v1", readable: true }];
      mocks.linkError = "folder_already_linked";
      const { container, root } = await render(dialog({ phase: "ready", accountId: "a" }));
      await act(async () => { get(container, "sync-removed-link-again")!.click(); });
      await settle();
      expect(get(container, "sync-vault-error")?.textContent).toContain(words);
      await act(async () => root.unmount());
    });

    it(`says it for Upload too (${language})`, async () => {
      await setLanguage(language);
      mocks.state.current = { phase: "ready", accountId: "a" };
      mocks.linkError = "folder_already_linked";
      const { container, root } = await render(dialog({ phase: "ready", accountId: "a" }));
      for (const id of ["sync-vault-start", "sync-vault-new"]) {
        await act(async () => { get(container, id)!.click(); });
        await settle();
      }
      expect(get(container, "sync-vault-error")?.textContent).toContain(words);
      await act(async () => root.unmount());
    });
  }
});

describe("the warning before files go into someone else's vault (#fzp6zb3i)", () => {
  const preview = async (sharing: { owner: string | null; files: string[] } | null) => {
    mocks.state.current = { phase: "ready", accountId: "a" };
    mocks.vaults = [{ vaultId: "v1", readable: true }];
    mocks.sharing = sharing;
    const { container, root } = await render(dialog({ phase: "ready", accountId: "a" }));
    for (const id of ["sync-vault-start", "sync-vault-link", "sync-vault-v1"]) {
      await act(async () => { get(container, id)!.click(); });
      await settle();
    }
    return { container, root };
  };

  for (const [language, one, two, unknown, button] of [
    ["en", "1 file from this folder will be uploaded to a vault shared by ada@example.test. Everyone in that vault will see it.",
      "2 files from this folder will be uploaded to a vault shared by ada@example.test. Everyone in that vault will see them.",
      "2 files from this folder will be uploaded to a vault that someone else shares with you.", "Upload 2 files"],
    ["ru", "Из этой папки загрузится 1 файл в хранилище, к которому у вас есть доступ от ada@example.test. Его увидят все участники этого хранилища.",
      "Из этой папки загрузятся 2 файла в хранилище, к которому у вас есть доступ от ada@example.test. Их увидят все участники этого хранилища.",
      "Из этой папки загрузятся 2 файла в хранилище, которым с вами поделились.", "Загрузить 2 файла"],
  ] as const) {
    it(`says how many files, whose vault and who will see them (${language})`, async () => {
      await setLanguage(language);
      for (const [sharing, text] of [
        [{ owner: "ada@example.test", files: ["Mine.md"] }, one],
        [{ owner: "ada@example.test", files: ["Mine.md", "Too.md"] }, two],
        [{ owner: null, files: ["Mine.md", "Too.md"] }, unknown],
      ] as const) {
        const { container, root } = await preview({ owner: sharing.owner, files: [...sharing.files] });
        expect(get(container, "sync-vault-share-warning")?.textContent).toContain(text);
        if (sharing.files.length === 2) expect(get(container, "sync-vault-continue")?.textContent).toBe(button);
        await act(async () => root.unmount());
      }
    });
  }

  for (const [language, one, two, later, button] of [
    ["en", "1 file in this folder stays on this computer. Nobody else in that vault will see it.", "2 files in this folder stay on this computer. Nobody else in that vault will see them.", "If you are allowed to edit later, Gumply will ask before it uploads them.", "Continue"],
    ["ru", "1 файл из этой папки останется на этом компьютере. Другие участники хранилища его не увидят.", "2 файла из этой папки останутся на этом компьютере. Другие участники хранилища их не увидят.", "Если позже вам разрешат редактировать, Gumply спросит, прежде чем загрузить их.", "Продолжить"],
  ] as const) {
    it(`a reader is told the files stay here, and gets no upload button (#crqrgwiu, ${language})`, async () => {
      await setLanguage(language);
      for (const [files, text] of [[["Mine.md"], one], [["Mine.md", "Too.md"], two], [[], null]] as const) {
        mocks.readOnly = { files: [...files] };
        const { container, root } = await preview(null);
        const said = get(container, "sync-vault-preview")!.textContent!;
        if (text) expect(said).toContain(text);
        expect(said.includes(later)).toBe(files.length > 0);
        expect(get(container, "sync-vault-continue")!.textContent).toBe(button);
        expect(get(container, "sync-vault-share-warning")).toBeNull();
        // Neither the engine's count nor a button promises an upload.
        expect(said).not.toContain("will upload");
        if (files.length) {
          await act(async () => { get(container, "sync-vault-toggle-files")!.click(); });
          expect(get(container, "sync-vault-files")?.textContent).toBe(files.join(""));
        } else expect(get(container, "sync-vault-toggle-files")).toBeNull();
        await act(async () => root.unmount());
      }
    });
  }

  it("has the focus on Cancel, and lists only the files that go up", async () => {
    const { container, root } = await preview({ owner: "ada@example.test", files: ["Mine.md"] });
    expect(document.activeElement).toBe(get(container, "sync-vault-cancel"));
    expect(get(container, "sync-vault-cancel")!.className).toBe("button-primary");
    expect(get(container, "sync-vault-continue")!.className).toBe("button-secondary");
    await act(async () => { get(container, "sync-vault-toggle-files")!.click(); });
    expect(get(container, "sync-vault-files")?.textContent).toBe("Mine.md");
    await act(async () => root.unmount());
  });

  it("isn't there for your own vault: the preview is as before", async () => {
    const { container, root } = await preview(null);
    expect(get(container, "sync-vault-share-warning")).toBeNull();
    expect(get(container, "sync-vault-continue")?.textContent).toBe("Continue");
    expect(get(container, "sync-vault-continue")!.className).toBe("button-primary");
    expect(document.activeElement).not.toBe(get(container, "sync-vault-cancel"));
    await act(async () => root.unmount());
  });
});

describe("a reader became an editor: ask before the upload (#v6nns3e8)", () => {
  const file = (path: string, action = "upload", ask = true) => ({ path, action, ask });
  const idle = (files: object[] | null, owner: string | null = "ada@example.test") => ({ kind: "vault", vaultId: "v1", state: "idle", role: "edit", ...(files ? { heldBack: { owner, files } } : {}) });
  const ready = { phase: "ready", accountId: "a", vaultId: "v1" };
  const open = async () => {
    mocks.state.current = ready;
    return render(createElement(SyncHeldBack));
  };

  for (const [language, text, upload, keep] of [
    ["en", "2 files from this folder will be uploaded to a vault shared by ada@example.test. Everyone in that vault will see them.", "Upload 2 files", "Keep them here"],
    ["ru", "Из этой папки загрузятся 2 файла в хранилище, к которому у вас есть доступ от ada@example.test. Их увидят все участники этого хранилища.", "Загрузить 2 файла", "Оставить здесь"],
  ] as const) {
    it(`says what will be seen by whom, and Enter keeps it here (${language})`, async () => {
      await setLanguage(language);
      const { container, root } = await open();
      expect(get(container, "sync-held-back")).toBeNull();
      await emit(idle([file("Diary.md"), file("Plan.md"), file("Kept.md", "upload", false)]));
      const prompt = get(container, "sync-held-back")!;
      expect(prompt.textContent).toContain(text);
      expect(get(container, "sync-held-back-files")!.textContent).toBe("Diary.mdPlan.md");
      expect(get(container, "sync-held-back-upload")!.textContent).toBe(upload);
      expect(document.activeElement).toBe(get(container, "sync-held-back-keep"));
      expect(document.activeElement!.textContent).toBe(keep);
      await act(async () => { (document.activeElement as HTMLElement).click(); });
      expect(mocks.answers).toEqual([{ upload: false, files: ["Diary.md", "Plan.md"] }]);
      expect(get(container, "sync-held-back")).toBeNull();
      await act(async () => root.unmount());
    });
  }

  it("Escape keeps them here", async () => {
    const { container, root } = await open();
    await emit(idle([file("Diary.md")]));
    await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(mocks.answers).toEqual([{ upload: false, files: ["Diary.md"] }]);
    expect(get(container, "sync-held-back")).toBeNull();
    await act(async () => root.unmount());
  });

  it("Upload sends exactly the files that were shown, and deletes are named", async () => {
    mocks.state.current = ready;
    const { container, root } = await open();
    await emit(idle([file("Diary.md"), file(".trash/t1/Plan.md", "delete")], null));
    const prompt = get(container, "sync-held-back")!;
    expect(prompt.textContent).toContain("1 file from this folder will be uploaded to a vault that someone else shares with you.");
    expect(prompt.textContent).toContain("1 file you deleted or moved here will be deleted or moved for everyone in that vault.");
    expect(get(container, "sync-held-back-files")!.textContent).toBe("Diary.mdDeleted: Plan.md");
    await act(async () => { get(container, "sync-held-back-upload")!.click(); });
    expect(mocks.answers).toEqual([{ upload: true, files: ["Diary.md", ".trash/t1/Plan.md"] }]);
    await act(async () => root.unmount());
  });

  it("stays through a round in progress and closes when nothing is left to ask", async () => {
    const { container, root } = await open();
    await emit(idle([file("Diary.md")]));
    await emit({ kind: "vault", vaultId: "v1", state: "syncing" });
    expect(get(container, "sync-held-back")).not.toBeNull();
    await emit(idle([file("Diary.md", "upload", false)]));
    expect(get(container, "sync-held-back")).toBeNull();
    await act(async () => root.unmount());
  });

  it("Vault settings offer no upload to someone who can only read again", async () => {
    mocks.state.current = { ...ready, state: "idle", role: "read", heldBack: { owner: null, files: [file("Diary.md", "upload", false)] } };
    const { container, root } = await render(dialog(ready));
    expect(get(container, "sync-read-only")).not.toBeNull();
    expect(get(container, "sync-kept-here")).toBeNull();
    await act(async () => root.unmount());
  });

  it("Vault settings count what was kept and can still upload it", async () => {
    mocks.state.current = { ...ready, state: "idle", role: "edit", heldBack: { owner: null, files: [file("Diary.md", "upload", false)] } };
    const { container, root } = await render(dialog(ready));
    expect(get(container, "sync-kept-here")!.textContent).toContain("1 change stays only on this computer");
    await act(async () => { get(container, "sync-kept-here-review")!.click(); });
    await act(async () => { get(container, "sync-held-back-upload")!.click(); });
    expect(mocks.answers).toEqual([{ upload: true, files: ["Diary.md"] }]);
    await emit(idle(null));
    expect(get(container, "sync-kept-here")).toBeNull();
    await act(async () => root.unmount());
  });
});

describe("an accepted vault that ended up not connected", () => {
  for (const [language, line, label] of [
    ["en", "This vault isn't connected to the vault that was shared with you.", "Not connected to the shared vault"],
    ["ru", "Это хранилище не подключено к тому, которым с вами поделились.", "Не подключено к общему хранилищу"],
  ] as const) {
    it(`is said in the dialog and the sidebar (${language})`, async () => {
      await setLanguage(language);
      mocks.state.current = { phase: "ready", accountId: "a", sharedNotConnected: true };
      const shown = await render(dialog({ phase: "ready", accountId: "a" }));
      expect(get(shown.container, "sync-shared-not-connected")?.textContent).toContain(line);
      expect(get(shown.container, "sync-vault-linked")).toBeNull();
      const sidebar = await render(createElement(SyncStatus, { onOpen: () => undefined }));
      expect(get(sidebar.container, "sync-status")?.textContent).toBe(label);
      await act(async () => { shown.root.unmount(); sidebar.root.unmount(); });
    });
  }

  it("is said at once when it happens while the dialog is open", async () => {
    mocks.state.current = { phase: "ready", accountId: "a", vaultId: "v1", state: "pending", openingShared: true };
    const { container, root } = await render(dialog({ phase: "ready", accountId: "a" }));
    expect(get(container, "sync-opening-shared")).not.toBeNull();
    expect(get(container, "sync-vault-linked")).toBeNull();
    await emit({ kind: "vault", vaultId: "v1", state: "error", error: "shared_not_connected" });
    expect(get(container, "sync-opening-shared")).toBeNull();
    expect(get(container, "sync-shared-not-connected")).not.toBeNull();
    expect(get(container, "sync-vault-linked")).toBeNull();
    await act(async () => root.unmount());
  });
});

describe("#4zy8whbt: Account adds this computer with the recovery key", () => {
  const typeInto = async (element: HTMLTextAreaElement, value: string) => {
    // React was loaded before the test's DOM, so it doesn't hear `input` events here: call its handler.
    const props = Object.entries(element).find(([key]) => key.startsWith("__reactProps$"))![1] as { onChange(event: unknown): void };
    await act(async () => props.onChange({ currentTarget: { value }, target: { value } }));
  };
  const account = (onChange: (state: unknown) => void = () => undefined) =>
    createElement(SyncDialog, { state: { phase: "needs-recovery", accountId: "a" } as never, onChange, onClose: () => undefined });

  for (const language of ["en", "ru"] as const) {
    it(`sends the words as typed, says plainly what was wrong, and moves on when they fit (${language})`, async () => {
      await setLanguage(language);
      const states: unknown[] = [];
      const { container, root } = await render(account((state) => states.push(state)));
      const input = get(container, "sync-recover-input") as HTMLTextAreaElement;
      const use = get(container, "sync-recover-use") as HTMLButtonElement;
      expect(container.querySelector('[data-testid="sync-setup"]')).toBeNull();
      expect(get(container, "sync-add-device-approve")).toBeNull();
      expect(input.getAttribute("spellcheck")).toBe("false");
      expect(input.getAttribute("autocomplete")).toBe("off");
      expect(use.disabled).toBe(true);
      await typeInto(input, "  ");
      expect(use.disabled).toBe(true);

      const texts: Record<string, string> = {};
      for (const code of ["recovery_words_count", "recovery_words_invalid", "recovery_mismatch", "no_recovery_key"]) {
        mocks.recoverError = code;
        await typeInto(input, "secret words typed here");
        expect(use.disabled).toBe(false);
        await act(async () => use.click());
        await settle();
        texts[code] = get(container, "sync-error")!.textContent ?? "";
        expect(texts[code]).not.toContain("secret");
        expect(input.value).toBe("secret words typed here");
      }
      expect(new Set(Object.values(texts)).size).toBe(4);
      if (language === "ru") for (const text of Object.values(texts)) expect(text).toMatch(/[а-я]/);

      mocks.recoverError = null;
      await act(async () => use.click());
      await settle();
      expect(mocks.recovered.at(-1)).toEqual({ phrase: "secret words typed here" });
      expect(states.at(-1)).toEqual({ phase: "ready", accountId: "a" });
      expect(input.value).toBe("");
      expect(get(container, "sync-error")).toBeNull();
      await act(async () => root.unmount());
    });
  }

  it("keeps Add a device next to it when that is offered", async () => {
    const { container, root } = await render(createElement(SyncDialog, { state: { phase: "needs-recovery", accountId: "a" } as never, onChange: () => undefined, onClose: () => undefined, onAddDevice: () => undefined }));
    expect(get(container, "sync-recover-input")).not.toBeNull();
    expect(get(container, "sync-add-device-approve")).not.toBeNull();
    await act(async () => root.unmount());
  });
});

describe("#4zy8whbt: Account makes a new recovery key", () => {
  const typeInto = async (element: HTMLInputElement, value: string) => {
    const props = Object.entries(element).find(([key]) => key.startsWith("__reactProps$"))![1] as { onChange(event: unknown): void };
    await act(async () => props.onChange({ currentTarget: { value }, target: { value } }));
  };
  const ready = (withVault = false) =>
    createElement(SyncDialog, { state: { phase: "ready", accountId: "a" } as never, onChange: () => undefined, onClose: () => undefined, withVault });

  for (const language of ["en", "ru"] as const) {
    it(`asks first, shows the words, and replaces the key only after the check (${language})`, async () => {
      await setLanguage(language);
      const { container, root } = await render(ready());
      const section = get(container, "sync-new-recovery")!;
      expect(get(container, "sync-word-0")).toBeNull();
      await act(async () => (get(container, "sync-new-recovery-start") as HTMLButtonElement).click());
      // The question names the risk, and Cancel has the focus.
      const ask = document.querySelector('[data-testid="sync-new-recovery-ask"]')!;
      expect(ask.textContent).toContain(language === "en" ? "Anyone who sees the new words can read all your vaults" : "Кто увидит новые слова, сможет прочитать все ваши хранилища");
      expect(document.activeElement?.getAttribute("data-testid")).toBe("sync-new-recovery-ask-cancel");
      await act(async () => (document.querySelector('[data-testid="sync-new-recovery-ask-cancel"]') as HTMLButtonElement).click());
      expect(mocks.renewCalls).toEqual([]);

      await act(async () => (get(container, "sync-new-recovery-start") as HTMLButtonElement).click());
      await act(async () => (document.querySelector('[data-testid="sync-new-recovery-ask-confirm"]') as HTMLButtonElement).click());
      await settle();
      expect(mocks.renewCalls).toEqual(["new"]);
      expect(get(container, "sync-word-11")!.textContent).toContain("lima");
      await typeInto(get(container, "sync-confirm-0") as HTMLInputElement, "charlie");
      await typeInto(get(container, "sync-confirm-1") as HTMLInputElement, "india");
      mocks.renewError = "recovery_mismatch";
      await act(async () => (get(container, "sync-confirm") as HTMLButtonElement).click());
      await settle();
      expect(get(container, "sync-error")!.textContent).not.toBe("");
      expect(get(container, "sync-word-0")).not.toBeNull();
      mocks.renewError = null;
      await act(async () => (get(container, "sync-confirm") as HTMLButtonElement).click());
      await settle();
      expect(mocks.renewCalls.at(-1)).toEqual({ words: ["charlie", "india"] });
      expect(get(container, "sync-word-0")).toBeNull();
      expect(get(container, "sync-new-recovery-done")).not.toBeNull();
      expect(section.isConnected).toBe(true);
      await act(async () => root.unmount());
      expect(mocks.renewCalls.filter((call) => call === "cancel")).toEqual([]);
    });
  }

  it("Cancel, or closing Account, forgets the new words", async () => {
    const { container, root } = await render(ready());
    for (const leave of ["cancel", "close"] as const) {
      await act(async () => (get(container, "sync-new-recovery-start") as HTMLButtonElement).click());
      await act(async () => (document.querySelector('[data-testid="sync-new-recovery-ask-confirm"]') as HTMLButtonElement).click());
      await settle();
      expect(get(container, "sync-word-0")).not.toBeNull();
      if (leave === "cancel") {
        await act(async () => (get(container, "sync-new-recovery-cancel") as HTMLButtonElement).click());
        expect(get(container, "sync-word-0")).toBeNull();
      } else {
        await act(async () => root.unmount());
      }
    }
    expect(mocks.renewCalls).toEqual(["new", "cancel", "new", "cancel"]);
  });

  it("isn't offered in the browser app's dialog", async () => {
    const { container, root } = await render(ready(true));
    expect(get(container, "sync-new-recovery")).toBeNull();
    await act(async () => root.unmount());
  });
});
