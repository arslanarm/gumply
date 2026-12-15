import { describe, expect, it, vi } from "vitest";
import { appendFile, open, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { VaultStore } from "../../../server/src/vault-store.js";
import { WebSocketServer } from "ws";
import { startTestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import { createServer } from "node:http";
import { startSyncTriggers } from "../../src/sync/sync-triggers.js";
import { createRuleHarness } from "./rules-harness.js";
import { scratchDir } from "../../../../test-support/scratch-dir";

function fakeStore() {
  const listeners = new Set<(path: string) => void>();
  return {
    onExternalActivity(listener: (path: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(path: string) {
      for (const listener of listeners) listener(path);
    },
  };
}

describe("W2 watcher trigger", () => {
  it("ten events within the quiet window give one round", async () => {
    vi.useFakeTimers();
    try {
      let runs = 0;
      const store = fakeStore();
      const triggers = startSyncTriggers({
        root: () => "/vault",
        vaultId: () => "v",
        store,
        run: async () => { runs += 1; },
        baseUrl: () => "http://127.0.0.1:1",
        getAccessToken: async () => null,
        getDeviceSession: async () => "s",
        log: () => undefined,
      });
      for (let index = 0; index < 10; index += 1) {
        store.emit(`/vault/Note ${index}.md`);
        vi.advanceTimersByTime(100);
      }
      await vi.advanceTimersByTimeAsync(2000);
      expect(runs).toBe(1);
      triggers.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a change outside the open vault", async () => {
    vi.useFakeTimers();
    try {
      let runs = 0;
      const store = fakeStore();
      const triggers = startSyncTriggers({
        root: () => "/vault",
        vaultId: () => "v",
        store,
        run: async () => { runs += 1; },
        baseUrl: () => "http://127.0.0.1:1",
        getAccessToken: async () => null,
        getDeviceSession: async () => "s",
        log: () => undefined,
      });
      store.emit("/other/Note.md");
      await vi.advanceTimersByTimeAsync(3000);
      expect(runs).toBe(0);
      triggers.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a sync write is not a trigger but an outside write is", async () => {
    const dir = await scratchDir("gumply-w2-watch-");
    const store = new VaultStore(dir, { syncBurstEvents: 10 });
    const seen: string[] = [];
    const off = store.onExternalActivity((path) => seen.push(path));
    try {
      store.startWatching();
      await store.syncWrite({ path: "sync.md", bytes: new TextEncoder().encode("sync"), kind: "page", history: "none", client: "Laptop" });
      await store.syncMkdir("sync-folder");
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(seen).toHaveLength(0);
      await writeFile(join(dir, "edit.md"), "edit");
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(seen.some((path) => path.endsWith("edit.md"))).toBe(true);
      for (let index = 0; index < 20; index += 1) {
        await store.syncWrite({ path: `burst-${index}.md`, bytes: new TextEncoder().encode("x"), kind: "page", history: "none", client: "Laptop" });
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(store.syncing).toBe(false);
    } finally {
      off();
      store.stopWatching();
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("#huc7dtwk: an edit right after a sync write still counts", () => {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
    const watched = async (options: ConstructorParameters<typeof VaultStore>[1] = {}) => {
      const dir = await scratchDir("gumply-huc7dtwk-");
      const store = new VaultStore(dir, { syncBurstEvents: 1000, ...options });
      await store.init();
      const seen: string[] = [];
      const off = store.onExternalActivity((path) => seen.push(relative(dir, path)));
      store.startWatching();
      const done = async () => {
        off();
        store.stopWatching();
        // #agr5un7e: a store task may still be writing in the folder (ENOTEMPTY under load): try again.
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      };
      return { dir, store, seen, done };
    };
    const write = (store: VaultStore, path: string, text: string) =>
      store.syncWrite({ path, bytes: new TextEncoder().encode(text), kind: "page", history: "none", client: "Laptop" });

    it("by another app, at once", async () => {
      const w = await watched();
      try {
        await write(w.store, "Plan.md", "from A\n");
        await settle();
        expect(w.seen).toEqual([]);
        await writeFile(join(w.dir, "Plan.md"), "from A\nedited on B\n");
        await settle();
        expect(w.seen).toContain("Plan.md");
      } finally {
        await w.done();
      }
    });

    it("in Gumply, at once", async () => {
      const w = await watched();
      try {
        await write(w.store, "Plan.md", "from A\n");
        await settle();
        const page = (await w.store.list()).find((item) => item.title === "Plan")!;
        await w.store.update(page.id, { content: "from A\nedited on B\n" });
        await settle();
        expect(w.seen).toContain("Plan.md");
      } finally {
        await w.done();
      }
    });

    it("after a sync move or removal too", async () => {
      const w = await watched();
      try {
        await write(w.store, "Old.md", "text\n");
        await w.store.syncMove("Old.md", "New.md", "rename");
        await write(w.store, "Gone.md", "text\n");
        await w.store.syncRemove("Gone.md");
        await settle();
        expect(w.seen).toEqual([]);
        await writeFile(join(w.dir, "New.md"), "text\nedited\n");
        await writeFile(join(w.dir, "Gone.md"), "made again\n");
        await settle();
        expect(w.seen).toEqual(expect.arrayContaining(["New.md", "Gone.md"]));
      } finally {
        await w.done();
      }
    });

    it("sync's own writes start nothing, also many in a row and the same page again", async () => {
      const w = await watched();
      try {
        for (let round = 0; round < 3; round += 1) {
          for (let index = 0; index < 10; index += 1) await write(w.store, `Page ${index}.md`, `round ${round}\n`);
        }
        await w.store.syncWriteConflictCopy("Page 0 (conflict).md", new TextEncoder().encode("copy\n"));
        await w.store.syncMkdir("Folder");
        await w.store.syncMove("Page 1.md", "Folder/Page 1.md", "move");
        await settle();
        expect(w.seen).toEqual([]);
      } finally {
        await w.done();
      }
    });

    it("what a sync write left decides, and only within its 5 s", async () => {
      const dir = await scratchDir("gumply-huc7dtwk-");
      const store = new VaultStore(dir);
      const echo = (path: string) => (store as unknown as { isSyncEcho(path: string): Promise<boolean> }).isSyncEcho(join(dir, path));
      try {
        await store.init();
        await write(store, "Old.md", "text\n");
        await store.syncMove("Old.md", "New.md", "rename");
        await store.syncMkdir("Folder");
        expect([await echo("Old.md"), await echo("New.md"), await echo("Folder"), await echo("Other.md")]).toEqual([true, true, true, false]);
        await writeFile(join(dir, "Old.md"), "back\n");
        await rm(join(dir, "Folder"), { recursive: true });
        expect([await echo("Old.md"), await echo("New.md"), await echo("Folder")]).toEqual([false, true, false]);
        const later = Date.now() + 5_100;
        vi.spyOn(Date, "now").mockReturnValue(later);
        expect(await echo("New.md")).toBe(false);
      } finally {
        vi.restoreAllMocks();
        await rm(dir, { recursive: true, force: true });
      }
    });

    /**
     * #sh9g6sfk: the clock the store reads stands still, so a slow, loaded run can't carry these past
     * the 5 s a sync write's record lasts; `later` moves it on when a test wants that.
     */
    const stillClock = () => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      return { later: (ms: number) => { now += ms; } };
    };

    it("the same bytes written again by another app are not a change, other bytes are", async () => {
      const w = await watched();
      stillClock();
      try {
        await write(w.store, "Plan.md", "same\n");
        await settle();
        await writeFile(join(w.dir, "Plan.md"), "same\n");
        await settle();
        expect(w.seen).toEqual([]);
        // The same clock, so this isn't passing only because nothing is heard.
        await writeFile(join(w.dir, "Plan.md"), "other\n");
        await vi.waitFor(() => expect(w.seen).toContain("Plan.md"), { timeout: 10_000, interval: 50 });
      } finally {
        vi.restoreAllMocks();
        await w.done();
      }
    });

    it("the same bytes written back by an app that empties the file first are not a change (#93p4x8pk)", async () => {
      // #agr5un7e: the waiting events are judged when the test says, once the bytes are back. With the
      // real 250 ms of quiet, a loaded machine could take longer than that to write them, and the empty
      // file was judged: a moment the test didn't mean to check.
      const w = await watched({ echoQuiet: { quietMs: 600_000, maxWaitMs: 600_000 } });
      stillClock();
      const path = join(w.dir, "Plan.md");
      const store = w.store as unknown as { echoChecks: Map<string, unknown>; judgeWaitingNow(key: string): void };
      /** The watcher heard the file and is waiting to judge it. */
      const heard = () => vi.waitFor(() => expect(store.echoChecks.has(path)).toBe(true), { timeout: 4_000, interval: 20 });
      try {
        await write(w.store, "Plan.md", "same\n");
        await settle();
        // Opening with "w" empties the file, and the watcher hears that before the bytes are back.
        // Judged at once, the empty file would be an edit.
        const file = await open(path, "w");
        await heard();
        await file.writeFile("same\n");
        await file.close();
        store.judgeWaitingNow(path);
        await settle();
        // A watcher event for the first rewrite that arrives late is judged too before checking.
        store.judgeWaitingNow(path);
        expect(w.seen).toEqual([]);
        // Other bytes, written the same way, are an edit.
        const other = await open(path, "w");
        await other.writeFile("other\n");
        await other.close();
        await heard();
        store.judgeWaitingNow(path);
        await vi.waitFor(() => expect(w.seen).toContain("Plan.md"), { timeout: 10_000, interval: 50 });
      } finally {
        vi.restoreAllMocks();
        await w.done();
      }
    });

    it("an app that never stops writing a file sync wrote is judged within about 1 s, not when it stops (#93p4x8pk)", async () => {
      const w = await watched();
      stillClock(); // the 5 s window doesn't run out here: only the ceiling can end the wait
      try {
        await write(w.store, "Plan.md", "same\n");
        await settle();
        // Another app appends every 100 ms, more often than the 250 ms of quiet the judging waits for.
        const started = performance.now();
        let writes = 0;
        while (!w.seen.includes("Plan.md") && performance.now() - started < 4_000) {
          await appendFile(join(w.dir, "Plan.md"), `line ${++writes}\n`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const elapsed = performance.now() - started;
        // Seen while the app was still writing, about 1 s after its first write.
        expect(w.seen).toContain("Plan.md");
        expect(elapsed).toBeLessThan(2_500);
      } finally {
        vi.restoreAllMocks();
        await w.done();
      }
    });

    it("an outside edit is still an edit when a sync write to the same file starts while it waits for quiet (#h6htdqkr)", async () => {
      const w = await watched();
      stillClock();
      const heard: string[] = [];
      const offFiles = w.store.onFileActivity((path) => heard.push(relative(w.dir, path)));
      try {
        await write(w.store, "Plan.md", "same\n");
        await settle();
        heard.length = 0;
        await writeFile(join(w.dir, "Plan.md"), "edited by another app\n");
        // The watcher has delivered the edit, so it is waiting for 250 ms of quiet; sync writes now.
        await vi.waitFor(() => expect(heard).toContain("Plan.md"), { timeout: 5_000, interval: 5 });
        await write(w.store, "Plan.md", "from the server\n");
        await vi.waitFor(() => expect(w.seen).toContain("Plan.md"), { timeout: 3_000, interval: 50 });
      } finally {
        offFiles();
        vi.restoreAllMocks();
        await w.done();
      }
    });

    it("the same bytes written again are still no change when a sync write starts while they wait (#h6htdqkr)", async () => {
      const w = await watched();
      stillClock();
      const heard: string[] = [];
      const offFiles = w.store.onFileActivity((path) => heard.push(relative(w.dir, path)));
      try {
        await write(w.store, "Plan.md", "same\n");
        await settle();
        heard.length = 0;
        await writeFile(join(w.dir, "Plan.md"), "same\n");
        await vi.waitFor(() => expect(heard).toContain("Plan.md"), { timeout: 5_000, interval: 5 });
        await write(w.store, "Plan.md", "from the server\n");
        await settle();
        await settle();
        expect(w.seen).toEqual([]);
      } finally {
        offFiles();
        vi.restoreAllMocks();
        await w.done();
      }
    });

    it("after 5 s the same bytes written again count as an edit", async () => {
      const w = await watched();
      const clock = stillClock();
      try {
        await write(w.store, "Plan.md", "same\n");
        await settle();
        clock.later(5_100);
        await writeFile(join(w.dir, "Plan.md"), "same\n");
        // By design: the write's record has run out, so this is an edit and the triggers see it.
        await vi.waitFor(() => expect(w.seen).toContain("Plan.md"), { timeout: 10_000, interval: 50 });
      } finally {
        vi.restoreAllMocks();
        await w.done();
      }
    });

    it("the round that same-bytes edit starts sends nothing", async () => {
      // B got the page from sync, the same bytes are written again, and B's round finds nothing to send.
      const h = await createRuleHarness();
      try {
        const a = await h.device("A", { "Plan.md": "same\n" });
        const b = await h.device("B");
        await a.sync.run();
        await b.sync.run();
        expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("same\n");
        const head = h.head();
        await writeFile(join(b.root, "Plan.md"), "same\n");
        await b.sync.run();
        expect(h.head()).toBe(head);
      } finally {
        await h.close();
      }
    });
  });

  it("syncRemoveTrash refuses paths outside .trash", async () => {
    const dir = await scratchDir("gumply-w2c-trash-");
    const store = new VaultStore(dir);
    try {
      await store.init();
      await writeFile(join(dir, "Plan.md"), "keep me");
      await expect(store.syncRemoveTrash(".trash/../Plan.md")).rejects.toBeTruthy();
      await expect(store.syncRemoveTrash("/tmp/Plan.md")).rejects.toBeTruthy();
      expect(await readFile(join(dir, "Plan.md"), "utf8")).toBe("keep me");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an in-app page save is a trigger", async () => {
    const dir = await scratchDir("gumply-w2-appwrite-");
    const store = new VaultStore(dir);
    const seen: string[] = [];
    const off = store.onExternalActivity((path) => seen.push(path));
    try {
      await store.init();
      const id = await store.seedDemoIfFirstRun("en");
      if (!id) throw new Error("no demo page");
      store.startWatching();
      seen.length = 0;
      await store.update(id, { content: "# changed\n" });
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      off();
      store.stopWatching();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("vault.updated for the open vault starts one round (besides the first open's)", async () => {
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const runs: number[] = [];
    let applied = 5;
    const triggers = startSyncTriggers({
      root: () => "/vault",
      vaultId: () => "v-open",
      appliedSeq: async () => applied,
      store: fakeStore(),
      run: async () => { runs.push(Date.now()); },
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      log: () => undefined,
    });
    try {
      await new Promise<void>((resolve) => server.once("connection", (socket) => {
        socket.send(JSON.stringify({ event: "vault.updated", vault: "v-open", seq: 5 }));
        socket.send(JSON.stringify({ event: "vault.updated", vault: "v-other", seq: 6 }));
        socket.send(JSON.stringify({ event: "vault.updated", vault: "v-open", seq: 6 }));
        setTimeout(resolve, 100);
      }));
      // One round for the first open, one for seq 6. Seq 5 (applied) and v-other start none.
      expect(runs).toHaveLength(2);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a dropped socket reconnects and runs one more round", async () => {
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const runs: number[] = [];
    let connections = 0;
    server.on("connection", (socket) => {
      connections += 1;
      if (connections === 1) setTimeout(() => socket.terminate(), 20);
    });
    const triggers = startSyncTriggers({
      root: () => "/vault",
      vaultId: () => "v",
      store: fakeStore(),
      run: async () => { runs.push(1); },
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      log: () => undefined,
      retryMs: 20,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(connections).toBeGreaterThanOrEqual(2);
      // The first open's round, plus one for the reconnect.
      expect(runs).toHaveLength(2);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("the first socket open starts a round (a change made before the socket was up isn't left waiting)", async () => {
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const runs: number[] = [];
    const triggers = startSyncTriggers({
      root: () => "/vault",
      vaultId: () => "v",
      store: fakeStore(),
      run: async () => { runs.push(1); },
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      log: () => undefined,
    });
    try {
      await new Promise<void>((resolve) => server.once("connection", () => setTimeout(resolve, 100)));
      expect(runs).toHaveLength(1);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("H2: a 4403 close asks the host to re-check once", async () => {
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    let forbidden = 0;
    server.on("connection", (socket) => setTimeout(() => socket.close(4403, "removed"), 10));
    const triggers = startSyncTriggers({
      root: () => "/vault",
      vaultId: () => "v",
      store: fakeStore(),
      run: async () => undefined,
      onForbiddenClose: () => { forbidden += 1; },
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      log: () => undefined,
      retryMs: 100_000,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(forbidden).toBe(1);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a 403 upgrade response stops and logs it", async () => {
    const server = new WebSocketServer({ port: 0, verifyClient: (_info, done) => done(false, 403, "no") });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const logs: string[] = [];
    let connections = 0;
    server.on("connection", () => { connections += 1; });
    const triggers = startSyncTriggers({
      root: () => "/vault",
      vaultId: () => "v",
      store: fakeStore(),
      run: async () => undefined,
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      log: (code) => logs.push(code),
      retryMs: 10,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(logs).toContain("sync_triggers_refused");
      const settled = connections;
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(connections).toBe(settled);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a second 401 upgrade response reports signed out and stops", async () => {
    const server = new WebSocketServer({ port: 0, verifyClient: (_info, done) => done(false, 401, "no") });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const logs: string[] = [];
    let connections = 0;
    server.on("connection", () => { connections += 1; });
    const triggers = startSyncTriggers({
      root: () => "/vault",
      vaultId: () => "v",
      store: fakeStore(),
      run: async () => undefined,
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      log: (code) => logs.push(code),
      retryMs: 10,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(logs).toContain("sync_triggers_signed_out");
      const settled = connections;
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(connections).toBe(settled);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("the 5-minute poll starts a round with fake timers", async () => {
    vi.useFakeTimers();
    try {
      let runs = 0;
      const triggers = startSyncTriggers({
        root: () => "/vault",
        vaultId: () => "v",
        store: fakeStore(),
        run: async () => { runs += 1; },
        baseUrl: () => "http://127.0.0.1:1",
        getAccessToken: async () => "token",
        getDeviceSession: async () => { throw new Error("down"); },
        log: () => undefined,
        retryMs: 1_000_000,
      });
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(runs).toBe(1);
      triggers.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to the poll while the socket is down", async () => {
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const runs: number[] = [];
    server.on("connection", (socket) => setTimeout(() => socket.terminate(), 10));
    const triggers = startSyncTriggers({
      root: () => "/vault",
      vaultId: () => "v",
      store: fakeStore(),
      run: async () => { runs.push(1); },
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      log: () => undefined,
      retryMs: 100_000,
      pollMs: 50,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(runs.length).toBeGreaterThanOrEqual(1);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a stale device session is refreshed, then the socket reconnects", async () => {
    const raw = createServer();
    const wss = new WebSocketServer({ noServer: true });
    let upgrades = 0;
    raw.on("upgrade", (req, socket, head) => {
      upgrades += 1;
      if (upgrades === 1) {
        const body = JSON.stringify({ error: "device_session_required" });
        socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    });
    await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", () => resolve()));
    const port = (raw.address() as { port: number }).port;
    const errors: string[] = [];
    const logs: string[] = [];
    let sessionForces = 0;
    const triggers = startSyncTriggers({
      root: () => "/vault", vaultId: () => "v",
      store: fakeStore(), run: async () => undefined,
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async (force?: boolean) => { sessionForces += force ? 1 : 0; return "session"; },
      onAuthError: (error) => errors.push(error),
      log: (code) => logs.push(code),
      retryMs: 10,
    });
    try {
      await expect.poll(() => upgrades, { timeout: 1000 }).toBeGreaterThanOrEqual(2);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(sessionForces).toBe(1);
      expect(errors).toEqual([]);
      expect(logs).not.toContain("sync_triggers_refused");
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => raw.close(() => resolve()));
    }
  });

  it("a later expiry refreshes again after a successful open", async () => {
    const raw = createServer();
    const wss = new WebSocketServer({ noServer: true });
    let upgrades = 0;
    raw.on("upgrade", (req, socket, head) => {
      upgrades += 1;
      if (upgrades % 2 === 1) {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit("connection", ws, req);
          setTimeout(() => ws.terminate(), 30);
        });
        return;
      }
      const body = JSON.stringify({ error: "device_session_required" });
      socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
    });
    await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", () => resolve()));
    const port = (raw.address() as { port: number }).port;
    const errors: string[] = [];
    let sessionForces = 0;
    const triggers = startSyncTriggers({
      root: () => "/vault", vaultId: () => "v",
      store: fakeStore(), run: async () => undefined,
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async (force?: boolean) => { sessionForces += force ? 1 : 0; return "session"; },
      onAuthError: (error) => errors.push(error),
      log: () => undefined,
      retryMs: 10,
    });
    try {
      await expect.poll(() => sessionForces, { timeout: 2000 }).toBeGreaterThanOrEqual(2);
      expect(errors).toEqual([]);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => raw.close(() => resolve()));
    }
  });

  it("a second device_session_required means the device was removed", async () => {
    const body = JSON.stringify({ error: "device_session_required" });
    const server = createServer();
    server.on("upgrade", (_req, socket) => {
      socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const errors: string[] = [];
    let upgrades = 0;
    server.on("upgrade", () => { upgrades += 1; });
    const triggers = startSyncTriggers({
      root: () => "/vault", vaultId: () => "v",
      store: fakeStore(), run: async () => undefined,
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onAuthError: (error) => errors.push(error),
      log: () => undefined,
      retryMs: 10,
    });
    try {
      await expect.poll(() => errors, { timeout: 1000 }).toContain("device_removed");
      expect(errors).not.toContain("not_allowlisted");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const settled = upgrades;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(upgrades).toBe(settled);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("unknown_account signs out", async () => {
    const body = JSON.stringify({ error: "unknown_account" });
    const server = createServer();
    server.on("upgrade", (_req, socket) => {
      socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const errors: string[] = [];
    const triggers = startSyncTriggers({
      root: () => "/vault", vaultId: () => "v",
      store: fakeStore(), run: async () => undefined,
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onAuthError: (error) => errors.push(error),
      log: () => undefined,
      retryMs: 10,
    });
    try {
      await expect.poll(() => errors, { timeout: 1000 }).toContain("signed_out");
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("sync_not_allowed is still not_allowlisted", async () => {
    const body = JSON.stringify({ error: "sync_not_allowed" });
    const server = createServer();
    server.on("upgrade", (_req, socket) => {
      socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const errors: string[] = [];
    const triggers = startSyncTriggers({
      root: () => "/vault", vaultId: () => "v",
      store: fakeStore(), run: async () => undefined,
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      onAuthError: (error) => errors.push(error),
      log: () => undefined,
      retryMs: 10,
    });
    try {
      await expect.poll(() => errors, { timeout: 1000 }).toContain("not_allowlisted");
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

});

/**
 * The real test server rejects a stale device session on the live relay with
 * 403 `device_session_required`. That is not "not allowlisted": the device
 * should refresh its session and keep syncing. Today the client treats every
 * 403 as `not_allowlisted` and stops — this test pins the desired behaviour and
 * fails until the client bug (#xgyde47h) is fixed.
 */
describe("live relay rejects a stale device session", () => {
  async function staleSession(baseUrl: string, accountId: string): Promise<string> {
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const authPublicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64");
    const auth = { authorization: "Bearer token" };
    const registered = (await (
      await fetch(`${baseUrl}/api/devices`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ name: "triggers", publicKey: Buffer.alloc(32, 7).toString("base64"), authPublicKey }),
      })
    ).json()) as { id: string };
    const challenged = (await (
      await fetch(`${baseUrl}/api/devices/${registered.id}/challenge`, { method: "POST", headers: auth })
    ).json()) as { challenge: string };
    const message = new TextEncoder().encode(
      `gumply-device-session/v1\n${challenged.challenge}\n${accountId}\n${registered.id}`,
    );
    const signature = Buffer.from(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, message)).toString("base64");
    const opened = (await (
      await fetch(`${baseUrl}/api/devices/${registered.id}/session`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ challenge: challenged.challenge, signature }),
      })
    ).json()) as { token: string };
    // Revoke the device, leaving the session stale.
    await fetch(`${baseUrl}/api/devices/${registered.id}`, {
      method: "DELETE",
      headers: { ...auth, "x-gumply-device-session": opened.token },
    });
    return opened.token;
  }

  it("refreshes on 403 device_session_required instead of stopping as not_allowlisted", async () => {
    const server = await startTestSyncServer();
    try {
      const session = await staleSession(server.baseUrl, server.accountId);
      const logs: string[] = [];
      const authErrors: string[] = [];
      const triggers = startSyncTriggers({
        root: () => "/vault",
        vaultId: () => "v",
        store: fakeStore(),
        run: async () => undefined,
        baseUrl: () => server.baseUrl,
        getAccessToken: async () => "token",
        getDeviceSession: async () => session,
        log: (code) => logs.push(code),
        onAuthError: (error) => authErrors.push(error),
        retryMs: 10,
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 200));
        // Desired: a stale session is refreshed, not reported as not allowlisted.
        expect(authErrors).not.toContain("not_allowlisted");
        expect(logs).not.toContain("sync_triggers_refused");
      } finally {
        triggers.stop();
      }
    } finally {
      await server.close();
    }
  });
});

describe("U8: invite.created reaches onInvite", () => {
  it("forwards an invite id and ignores a message without one", async () => {
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const invites: string[] = [];
    const triggers = startSyncTriggers({
      root: () => "/vault",
      vaultId: () => "v",
      store: fakeStore(),
      run: async () => undefined,
      onInvite: (id) => invites.push(id),
      baseUrl: () => `http://127.0.0.1:${port}`,
      getAccessToken: async () => "token",
      getDeviceSession: async () => "session",
      log: () => undefined,
      retryMs: 100_000,
    });
    try {
      await new Promise<void>((resolve) => server.once("connection", (socket) => {
        socket.send(JSON.stringify({ event: "invite.created", inviteId: "invite-1" }));
        socket.send(JSON.stringify({ event: "invite.created" }));
        socket.send(JSON.stringify({ event: "invite.created", inviteId: 42 }));
        setTimeout(resolve, 100);
      }));
      expect(invites).toEqual(["invite-1"]);
    } finally {
      triggers.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
