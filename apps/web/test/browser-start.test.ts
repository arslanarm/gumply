import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../src/i18n/en.json";
import ru from "../src/i18n/ru.json";
import {
  browserStartMode,
  browserStarted,
  chooseBrowserStart,
  consumeDemoStart,
  ensurePersistenceResult,
  firstSeenAt,
  persistMessageKey,
  requestPersistence,
  storageEstimate,
  storedPersistResult,
} from "../src/lib/browser-start.js";
import { REMINDER_AFTER_MS, shouldShowExportReminder } from "../src/lib/export-reminder.js";

/** A Map-backed Storage, enough for the browser-start/reminder modules. */
class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

beforeEach(() => {
  vi.stubGlobal("localStorage", new MemoryStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("B4: first-visit choice and persistence", () => {
  it("requestPersistence reports granted, denied and unsupported", async () => {
    vi.stubGlobal("navigator", { storage: { persist: async () => true } });
    expect(await requestPersistence()).toBe("granted");
    vi.stubGlobal("navigator", { storage: { persist: async () => false } });
    expect(await requestPersistence()).toBe("denied");
    vi.stubGlobal("navigator", { storage: {} });
    expect(await requestPersistence()).toBe("unsupported");
  });

  it("a refused persist() maps to the warning shown to the user", async () => {
    vi.stubGlobal("navigator", { storage: { persist: async () => false } });
    const result = await chooseBrowserStart("empty");
    expect(result).toBe("denied");
    expect(storedPersistResult()).toBe("denied");
    expect(persistMessageKey(result)).toBe("browser.persistDenied");
    // The warning is a real, non-empty string in both languages.
    expect(en.browser.persistDenied.length).toBeGreaterThan(0);
    expect(ru.browser.persistDenied.length).toBeGreaterThan(0);
    expect(en.browser.storageNote).toContain("stored in this browser only");
    expect(ru.browser.storageNote).toContain("только в этом браузере");
  });

  it("records the empty/demo choice and the first-seen time", async () => {
    vi.stubGlobal("navigator", { storage: { persist: async () => true } });
    expect(browserStarted()).toBe(false);
    await chooseBrowserStart("demo");
    expect(browserStarted()).toBe(true);
    expect(browserStartMode()).toBe("demo");
    expect(firstSeenAt()).toBeGreaterThan(0);
  });

  it("bounds a pending persist() and keeps a late real answer", async () => {
    vi.useFakeTimers();
    const granted = new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 5000));
    vi.stubGlobal("navigator", { storage: { persist: () => granted } });
    const pending = requestPersistence();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toBe("unsupported");
    expect(storedPersistResult()).toBeNull(); // a timed-out result isn't kept
    await vi.advanceTimersByTimeAsync(2000); // the real answer arrives
    expect(storedPersistResult()).toBe("granted");
  });

  it("does not hang on a persist() that never resolves", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { storage: { persist: () => new Promise<boolean>(() => undefined) } });
    const pending = requestPersistence();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await pending).toBe("unsupported");
  });

  it("callers never store a timed-out result", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { storage: { persist: () => new Promise<boolean>(() => undefined) } });
    const firstVisit = chooseBrowserStart("empty");
    await vi.advanceTimersByTimeAsync(3000);
    expect(await firstVisit).toBe("unsupported");
    expect(storedPersistResult()).toBeNull(); // the next boot asks again

    localStorage.setItem("gumply:browser-started", "1");
    localStorage.removeItem("gumply:persist-result");
    const boot = ensurePersistenceResult();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await boot).toBe("unsupported");
    expect(storedPersistResult()).toBeNull();
  });

  it("asks for persistence on boot when no result was stored (tab closed mid-prompt)", async () => {
    const store = localStorage;
    store.setItem("gumply:browser-started", "1");
    vi.stubGlobal("navigator", { storage: { persist: async () => false } });
    expect(storedPersistResult()).toBeNull();
    expect(await ensurePersistenceResult()).toBe("denied");
    expect(storedPersistResult()).toBe("denied");
  });

  it("arms the demo for the first vault only", async () => {
    vi.stubGlobal("navigator", { storage: { persist: async () => true } });
    await chooseBrowserStart("demo");
    expect(consumeDemoStart()).toBe(true);
    expect(consumeDemoStart()).toBe(false); // a later, newly created vault starts empty
  });

  it("storageEstimate reports used and available bytes", async () => {
    vi.stubGlobal("navigator", { storage: { estimate: async () => ({ usage: 1024, quota: 4096 }) } });
    expect(await storageEstimate()).toEqual({ used: 1024, available: 3072 });
  });
});

describe("B4: the 7-day export reminder", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 10 * DAY;
  const base = { now, firstSeen: now - 8 * DAY, lastExport: null, dismissedAt: null, synced: false };

  it("appears after 7 days with no export", () => {
    expect(REMINDER_AFTER_MS).toBe(7 * DAY);
    expect(shouldShowExportReminder(base)).toBe(true);
    expect(shouldShowExportReminder({ ...base, firstSeen: now - 6 * DAY })).toBe(false);
  });

  it("does not appear for a synced vault, after a recent export, or while snoozed", () => {
    expect(shouldShowExportReminder({ ...base, synced: true })).toBe(false);
    expect(shouldShowExportReminder({ ...base, lastExport: now - DAY })).toBe(false);
    expect(shouldShowExportReminder({ ...base, dismissedAt: now - DAY })).toBe(false); // snoozed
    expect(shouldShowExportReminder({ ...base, dismissedAt: now - 8 * DAY })).toBe(true); // snooze expired
    expect(shouldShowExportReminder({ ...base, firstSeen: null, lastExport: null })).toBe(false);
  });
});
