import { afterEach, expect, it, vi } from "vitest";
import { createVault, setActiveVault } from "../src/lib/vaults.js";
import { installBrowserSyncBridge } from "../src/lib/browser-sync-bridge.js";

const sent = vi.hoisted(() => [] as unknown[]);
vi.mock("../src/api/worker-transport.js", () => ({
  onWorkerSyncState: () => () => undefined,
  workerCommand: async (...args: unknown[]) => { sent.push(args); },
  workerTransportEnabled: () => true,
}));

afterEach(() => vi.unstubAllGlobals());

it("turning sync on in the browser sends the open vault's name along (#qbasczih)", async () => {
  const items = new Map<string, string>();
  const storage = { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value), removeItem: (key: string) => void items.delete(key) };
  const window = {} as { gumplySync?: { command(name: string, args?: unknown): Promise<unknown> } };
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  vi.stubGlobal("window", window);
  installBrowserSyncBridge();
  await window.gumplySync!.command("sync.vault.turnOn", { root: "", confirmNotSynced: true });
  createVault("Travel", { id: "vault-t", now: 1 });
  setActiveVault("vault-t");
  await window.gumplySync!.command("sync.vault.turnOn", { root: "", confirmNotSynced: true });
  await window.gumplySync!.command("sync.vault.detect", { root: "" });
  expect(sent).toEqual([
    ["sync.vault.turnOn", { root: "/vault", confirmNotSynced: true }],
    ["sync.vault.turnOn", { root: "/vault", confirmNotSynced: true, name: "Travel" }],
    ["sync.vault.detect", { root: "/vault" }],
  ]);
});
