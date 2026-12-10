import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SafeStorageTokenStore } from "../../src/sync-token-store.js";
import { ACTIVATABLE_CANDIDATES, shouldWakeSecretService, wakeSecretService, type BusCall, type BusReply } from "../../src/sync/keyring-wake.js";

const reply = (stdout: string, ok = true): BusReply => ({ ok, stdout });

describe("L3 Linux keyring wake", () => {
  it("only runs on Linux with gnome-libsecret and no basic_text hatch", () => {
    expect(shouldWakeSecretService({ platform: "linux", store: "gnome-libsecret", env: {} })).toBe(true);
    expect(shouldWakeSecretService({ platform: "linux", store: "kwallet6", env: {} })).toBe(false);
    expect(shouldWakeSecretService({ platform: "linux", store: null, env: {} })).toBe(false);
    expect(shouldWakeSecretService({ platform: "darwin", store: "gnome-libsecret", env: {} })).toBe(false);
    expect(shouldWakeSecretService({ platform: "linux", store: "gnome-libsecret", env: { GUMPLY_SYNC_PASSWORD_STORE: "basic" } })).toBe(false);
  });

  it("polls the Secret Service after starting the wallet", () => {
    const calls: string[][] = [];
    let pings = 0;
    const call: BusCall = (args) => {
      calls.push(args);
      const method = args[4];
      if (method === "org.freedesktop.DBus.NameHasOwner") {
        pings += 1;
        return reply(pings >= 3 ? "   boolean true" : "   boolean false");
      }
      if (method === "org.freedesktop.DBus.ListActivatableNames") {
        return reply(ACTIVATABLE_CANDIDATES.map((name) => `   string "${name}"`).join("\n"));
      }
      if (method === "org.freedesktop.DBus.StartServiceByName") return reply("   uint32 1");
      return reply("");
    };
    let time = 0;
    expect(wakeSecretService({ call, now: () => time, sleep: (ms) => { time += ms; }, totalMs: 2000 })).toBe("activated:org.kde.kwalletd6");
    const started = calls.filter((args) => args[4] === "org.freedesktop.DBus.StartServiceByName").map((args) => args[5]);
    expect(started).toEqual(["string:org.kde.kwalletd6"]);
    expect(pings).toBeGreaterThanOrEqual(3);
    expect(time).toBeLessThanOrEqual(2000);
  });

  it("gives up within the 2 s budget and every call gets only what is left", () => {
    let time = 0;
    const timeouts: number[] = [];
    const call: BusCall = (args, timeoutMs) => {
      timeouts.push(timeoutMs);
      time += timeoutMs; // worst case: every call uses its whole timeout
      if (args[4] === "org.freedesktop.DBus.NameHasOwner") return reply("boolean false");
      return reply(ACTIVATABLE_CANDIDATES.map((name) => `string "${name}"`).join("\n"));
    };
    expect(wakeSecretService({ call, now: () => time, sleep: (ms) => { time += ms; }, totalMs: 2000 })).toBe("timeout");
    expect(timeouts.length).toBeGreaterThan(0);
    expect(timeouts.every((value) => value >= 1 && value <= 2000)).toBe(true);
    expect(timeouts.reduce((sum, value) => sum + value, 0)).toBeLessThanOrEqual(2000);
    expect(time).toBeLessThanOrEqual(2000);
  });

  it("reports unavailable when dbus-send is missing", () => {
    expect(wakeSecretService({ call: () => null })).toBe("unavailable");
  });

  it("keeps an undecryptable session file instead of deleting it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-l3-session-"));
    try {
      const file = join(dir, "sync-session.json");
      await writeFile(file, JSON.stringify({ version: 1, data: "not-decryptable" }));
      const store = new SafeStorageTokenStore(file, {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => "gnome_libsecret",
        encryptString: (text) => Buffer.from(text),
        decryptString: () => { throw new Error("no keyring"); },
      }, () => undefined, { platform: "linux" });
      await expect(store.load()).resolves.toBeNull();
      expect(existsSync(file)).toBe(true);
      expect(await readFile(file, "utf8")).toContain("not-decryptable");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
