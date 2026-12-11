/**
 * Render the Sync dialog and the Members list in jsdom: a linked vault must never offer
 * Upload/Link, including while sign-in is being renewed.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { SyncDialog } from "../src/components/SyncDialog.js";
import { SyncShare } from "../src/components/SyncShare.js";
import { setupDom } from "./support/editor.js";
import { setLanguage } from "../src/i18n/index.js";
const mocks = vi.hoisted(() => ({
  state: { current: {} as Record<string, unknown> },
  members: [] as Array<Record<string, unknown>>,
}));

vi.mock("../src/lib/sync-bridge.js", () => ({
  isAccountSyncState: () => true,
  syncBridge: () => ({ onState: () => () => undefined, command: async () => ({}) }),
  syncCommand: async (name: string) => {
    if (name === "sync.state") return mocks.state.current;
    if (name === "sync.members.list") return mocks.members;
    if (name === "sync.listDevices" || name === "sync.invites.list" || name === "sync.vault.list") return [];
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

afterEach(async () => { document.body.replaceChildren(); await setLanguage("en"); });

describe("SyncDialog: a linked vault never offers Upload/Link", () => {
  it("shows the linked vault in ready instead of the setup buttons", async () => {
    mocks.state.current = { phase: "ready", accountId: "a", state: "idle", vaultId: "v1", role: "owner" };
    const { container, root } = await render(createElement(SyncDialog, { state: { phase: "ready", accountId: "a" }, onChange: () => undefined, onClose: () => undefined }));
    expect(container.querySelector('[data-testid="sync-vault-linked"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sync-vault-start"]')).toBeNull();
    expect(container.querySelector('[data-testid="sync-vault-new"]')).toBeNull();
    expect(container.querySelector('[data-testid="sync-vault-link"]')).toBeNull();
    await act(async () => root.unmount());
  });

  it("keeps the vault linked while sign-in is renewed", async () => {
    mocks.state.current = { phase: "renew", accountId: "a", state: "offline", vaultId: "v1", role: "owner" };
    const { container, root } = await render(createElement(SyncDialog, { state: { phase: "renew", accountId: "a" }, onChange: () => undefined, onClose: () => undefined }));
    expect(container.querySelector('[data-testid="sync-sign-in-again"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sync-vault-linked"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sync-vault-start"]')).toBeNull();
    await act(async () => root.unmount());
  });

  it("renders the Russian labels with the same separators", async () => {
    await setLanguage("ru");
    mocks.members = [
      { accountId: "owner-account", role: "owner", state: "active", email: "owner@example.com" },
      { accountId: "invited", role: "edit", state: "pending", email: "invited@example.com" },
    ];
    const { container, root } = await render(createElement(SyncShare, { vaultId: "v1", accountId: "owner-account", focusInviteId: null, onAccepted: () => undefined }));
    const rows = [...container.querySelectorAll('[data-testid^="sync-member-"]')] as HTMLElement[];
    const texts = rows.map((row) => row.textContent?.replace(/\s+/g, " ").trim());
    expect(texts.some((text) => text?.startsWith("owner@example.com · Владелец"))).toBe(true);
    expect(texts.some((text) => text?.startsWith("invited@example.com · ожидает · Может редактировать"))).toBe(true);
    await act(async () => root.unmount());
  });
});

describe("Members list: the visible row separates the account and the role", () => {
  it("renders 'account · role' and 'account · invited · role'", async () => {
    mocks.members = [
      { accountId: "owner-account", role: "owner", state: "active", email: "owner@example.com" },
      { accountId: "invited", role: "edit", state: "pending", email: "invited@example.com" },
    ];
    const { container, root } = await render(createElement(SyncShare, { vaultId: "v1", accountId: "owner-account", focusInviteId: null, onAccepted: () => undefined }));
    const rows = [...container.querySelectorAll('[data-testid^="sync-member-"]')] as HTMLElement[];
    const texts = rows.map((row) => row.textContent?.replace(/\s+/g, " ").trim());
    expect(texts.some((text) => text?.startsWith("owner@example.com · Owner"))).toBe(true);
    expect(texts.some((text) => text?.startsWith("invited@example.com · invited · Can edit"))).toBe(true);
    await act(async () => root.unmount());
  });

  it("renders the Russian labels with the same separators", async () => {
    await setLanguage("ru");
    mocks.members = [
      { accountId: "owner-account", role: "owner", state: "active", email: "owner@example.com" },
      { accountId: "invited", role: "edit", state: "pending", email: "invited@example.com" },
    ];
    const { container, root } = await render(createElement(SyncShare, { vaultId: "v1", accountId: "owner-account", focusInviteId: null, onAccepted: () => undefined }));
    const rows = [...container.querySelectorAll('[data-testid^="sync-member-"]')] as HTMLElement[];
    const texts = rows.map((row) => row.textContent?.replace(/\s+/g, " ").trim());
    expect(texts.some((text) => text?.startsWith("owner@example.com · Владелец"))).toBe(true);
    expect(texts.some((text) => text?.startsWith("invited@example.com · ожидает · Может редактировать"))).toBe(true);
    await act(async () => root.unmount());
  });
});
