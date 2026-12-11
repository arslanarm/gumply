/** A browser vault's name where people meet it: the switcher that renames it, and the account's list that shows it (#qbasczih). */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { BrowserAccountDialog } from "../src/components/BrowserAccountDialog.js";
import { VaultSwitcher } from "../src/components/VaultSwitcher.js";
import { createVault, listVaults, renameVault, setActiveVault } from "../src/lib/vaults.js";
import { setLanguage } from "../src/i18n/index.js";
import { setupDom } from "./support/editor.js";

const mocks = vi.hoisted(() => ({ sent: [] as unknown[], vaults: [] as unknown[], devices: [] as unknown[], revoked: [] as string[] }));
vi.mock("../src/api/worker-transport.js", async (original) => ({
  ...(await original<typeof import("../src/api/worker-transport.js")>()),
  workerTransportEnabled: () => true,
  setSyncOpen: () => undefined,
  workerCommand: async (name: string, args?: unknown) => {
    if (name === "sync.vault.list") return mocks.vaults;
    if (name === "sync.vault.rename") mocks.sent.push(args);
    return {};
  },
}));
vi.mock("../src/lib/auth-config.js", () => ({ authConfig: () => ({}), clearStoredAuthConfig: () => undefined, isSignInConfigured: () => true }));
vi.mock("../src/lib/browser-device.js", () => ({
  BrowserDevice: class {
    status = async () => ({ state: "ready", deviceName: "Browser" });
    devices = async () => mocks.devices;
    revoke = async (id: string) => void mocks.revoked.push(id);
  },
}));

let root: Root;
let container: HTMLElement;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
async function render(element: ReactElement): Promise<void> {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
}
const all = (id: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const click = async (element: HTMLElement) => {
  await act(async () => element.click());
  await settle();
};

beforeEach(async () => {
  setupDom();
  vi.stubGlobal("HTMLInputElement", window.HTMLInputElement);
  // Also because React came first: it falls back to this old way of hearing a focused input.
  Object.assign(window.HTMLElement.prototype, { attachEvent: () => undefined, detachEvent: () => undefined });
  const items = new Map<string, string>();
  const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  mocks.sent.length = 0;
  createVault("Travel", { id: "vault-t", now: 1 });
  setActiveVault("vault-t");
  await setLanguage("en");
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("the switcher sends a name that is still waiting when the vault opens", async () => {
  renameVault("vault-t", "Trips");
  await render(createElement(VaultSwitcher));
  expect(mocks.sent).toEqual([{ name: "Trips" }]);
});

it("the switcher sends a rename at once", async () => {
  await render(createElement(VaultSwitcher));
  expect(mocks.sent).toEqual([]);
  await click(all("vault-switcher-button")[0]!);
  await click(container.querySelector<HTMLElement>('[data-vault-id="vault-t"] [data-testid="vault-switcher-rename"]')!);
  const input = all("vault-switcher-rename-input")[0] as HTMLInputElement;
  await act(async () => {
    // React was loaded before the test's DOM, so it doesn't hear `input` events here: call its handler.
    const props = Object.entries(input).find(([key]) => key.startsWith("__reactProps$"))![1] as { onChange(event: unknown): void };
    props.onChange({ target: { value: "Trips" } });
  });
  await click(all("vault-switcher-rename-save")[0]!);
  expect(mocks.sent).toEqual([{ name: "Trips" }]);
});

it("the account lists synced vaults by name, and opens one under its name", async () => {
  mocks.vaults = [{ vaultId: "v1", readable: true, name: "Home notes", deviceName: "Laptop" }, { vaultId: "v2", readable: true, deviceName: "Laptop" }];
  await render(createElement(BrowserAccountDialog, { open: true, onClose: () => undefined }));
  expect(all("browser-account-server-v1")[0]!.textContent).toContain("Home notes");
  expect(all("browser-account-server-v2")[0]!.textContent).toContain("Laptop");
  await click(all("browser-account-open-v1")[0]!);
  expect(listVaults().map((vault) => vault.name)).toEqual(["Travel", "Home notes"]);
});

it("removing a device asks first here too, and Escape answers only the question (#e38iyzkh)", async () => {
  mocks.devices = [{ id: "d1", name: "Browser", current: true }, { id: "d2", name: "Desktop", current: false }];
  const closed = vi.fn();
  await render(createElement(BrowserAccountDialog, { open: true, onClose: closed }));
  await click(all("browser-account-revoke-d2")[0]!);
  expect(all("sync-revoke-confirm")[0]!.textContent).toContain("Desktop will stop syncing all your vaults.");
  await act(async () => { document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(all("sync-revoke-confirm")).toHaveLength(0);
  expect(closed).not.toHaveBeenCalled();
  expect(mocks.revoked).toEqual([]);
  await click(all("browser-account-revoke-d2")[0]!);
  await click(all("sync-revoke-confirm-confirm")[0]!);
  expect(mocks.revoked).toEqual(["d2"]);
});
