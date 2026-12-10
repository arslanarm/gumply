import { describe, expect, it, vi } from "vitest";
import { VaultSwitcher, type SwitchedServer } from "../src/vault-switch";

let nextPort = 30000;
function server(): SwitchedServer {
  return { url: `http://127.0.0.1:${nextPort++}` };
}

describe("vault switch (#dw2damj8)", () => {
  it("reopens the previous vault when the new start fails, and logs it", async () => {
    const open = new Set<SwitchedServer>();
    const logs: string[] = [];
    const opened: Array<[string, boolean]> = [];
    const start = vi.fn(async (path: string) => {
      if (path === "/b") throw Object.assign(new Error("denied"), { code: "EPERM" });
      const created = server();
      open.add(created);
      return created;
    });
    const close = vi.fn(async (closing: SwitchedServer) => {
      open.delete(closing);
    });
    const switcher = new VaultSwitcher({
      start,
      close,
      log: (code) => logs.push(code),
      opened: (_server, path, restored) => {
        opened.push([path, restored]);
      },
    });

    await switcher.request("/a");
    await expect(switcher.request("/b")).rejects.toMatchObject({ path: "/b", code: "EPERM", restored: true });

    expect(switcher.current?.path).toBe("/a");
    expect(logs).toContain("server-start-failed:EPERM");
    expect(logs).toContain("server-restore-previous");
    expect(opened).toContainEqual(["/a", true]);
    // Exactly the restored vault is open: the failed target left no server behind.
    expect(open.size).toBe(1);
  });

  it("reports no server when the restore fails too", async () => {
    const logs: string[] = [];
    const start = vi.fn(async (path: string) => {
      if (path === "/b") throw Object.assign(new Error("denied"), { code: "EPERM" });
      if (start.mock.calls.length === 1) return server();
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    });
    const switcher = new VaultSwitcher({
      start,
      close: async () => undefined,
      log: (code) => logs.push(code),
    });

    await switcher.request("/a");
    await expect(switcher.request("/b")).rejects.toMatchObject({ code: "EPERM", restored: false });

    expect(switcher.current).toBeNull();
    expect(logs).toContain("server-start-failed:EPERM");
    expect(logs).toContain("server-restore-previous");
    expect(logs).toContain("server-restore-failed:ENOENT");
  });

  it("serializes overlapping switches: one server left, the last request wins", async () => {
    const open = new Set<SwitchedServer>();
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const started: string[] = [];
    const start = async (path: string) => {
      started.push(path);
      if (path === "/b") await bGate;
      const created = server();
      open.add(created);
      return created;
    };
    const close = async (closing: SwitchedServer) => {
      open.delete(closing);
    };
    const switcher = new VaultSwitcher({ start, close, log: () => undefined });

    await switcher.request("/a");
    const b = switcher.request("/b");
    const c = switcher.request("/c");
    releaseB();
    await Promise.all([b, c]);

    expect(switcher.current?.path).toBe("/c");
    expect(open.size).toBe(1);
    expect([...open][0]).toBe(switcher.current?.server);
    expect(switcher.switching).toBe(false);
  });

  it("treats a hung start as a failure at the deadline and closes a late server", async () => {
    vi.useFakeTimers();
    try {
      const open = new Set<SwitchedServer>();
      const discarded: SwitchedServer[] = [];
      const logs: string[] = [];
      let releaseB!: (server: SwitchedServer) => void;
      const hanging = new Promise<SwitchedServer>((resolve) => {
        releaseB = resolve;
      });
      const start = async (path: string) => {
        if (path === "/b") return hanging;
        const created = server();
        open.add(created);
        return created;
      };
      const switcher = new VaultSwitcher({
        start,
        close: async (closing) => {
          open.delete(closing);
        },
        discard: async (late) => {
          open.delete(late);
          discarded.push(late);
        },
        log: (code) => logs.push(code),
      });

      await switcher.request("/a");
      const b = switcher.request("/b");
      const bOutcome = b.then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(switcher.switching).toBe(true);

      // At the deadline the hung start counts as a failure and the old vault returns.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await bOutcome).toMatchObject({ path: "/b", code: "timeout", restored: true });
      expect(logs).toContain("server-start-failed:timeout");
      expect(logs).toContain("server-restore-previous");
      expect(switcher.current?.path).toBe("/a");

      // If the abandoned start arrives later, it is closed, never loaded.
      const late = server();
      open.add(late);
      releaseB(late);
      await vi.advanceTimersByTimeAsync(0);
      expect(discarded).toContain(late);
      expect(switcher.current?.path).toBe("/a");
      expect(switcher.switching).toBe(false);
      expect(open.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a request that a newer one replaces before it starts", async () => {
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const started: string[] = [];
    const switcher = new VaultSwitcher({
      start: async (path) => {
        started.push(path);
        if (path === "/b") await bGate;
        return server();
      },
      close: async () => undefined,
      log: () => undefined,
    });

    await switcher.request("/a");
    const b = switcher.request("/b");
    const c = switcher.request("/c");
    const d = switcher.request("/d");
    releaseB();
    await Promise.all([b, c, d]);

    // C was still queued when D arrived, so it never ran.
    expect(started).not.toContain("/c");
    expect(switcher.current?.path).toBe("/d");
  });
});
