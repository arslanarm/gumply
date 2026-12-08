import { describe, expect, it, vi } from "vitest";
import { startSyncTriggers } from "../../src/sync/sync-triggers.js";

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
});
