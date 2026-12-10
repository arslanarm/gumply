import { afterEach, describe, expect, it } from "vitest";
import { historySourceLabel } from "../src/lib/history-source-label.js";
import { setLanguage, t } from "../src/i18n/index.js";

// #9cdwggcy: History names the device (and person) a synced version came from.
describe("History source label", () => {
  afterEach(async () => {
    await setLanguage("en");
  });

  it("a synced version names its device, and another person's device with the person", async () => {
    await setLanguage("en");
    expect(historySourceLabel({ source: "sync", reason: "sync", client: "Laptop" }, t)).toBe("From Laptop");
    expect(historySourceLabel({ source: "sync", reason: "sync", client: "Laptop (Ann)" }, t)).toBe("From Laptop (Ann)");
    expect(historySourceLabel({ source: "sync", reason: "merge", client: "Desktop" }, t)).toBe("Merged with Desktop");
    // A Trash written by a sync keeps its "Before the Trash" note beside the device label.
    expect(historySourceLabel({ source: "sync", reason: "trash", client: "Desktop" }, t)).toBe("From Desktop");
  });

  it("never shows a raw message key for a sync row (the label before #9cdwggcy)", async () => {
    await setLanguage("en");
    for (const reason of ["sync", "merge", "before-sync", "trash", undefined] as const) {
      const label = historySourceLabel({ source: "sync", ...(reason ? { reason } : {}) }, t);
      expect(label).not.toMatch(/^history\./);
    }
    expect(historySourceLabel({ source: "sync", reason: "before-sync" }, t)).toBe("Before sync");
    // An older synced row with no stored device keeps the plain label.
    expect(historySourceLabel({ source: "sync", reason: "sync" }, t)).toBe("Sync");
  });

  it("is translated into Russian without gendered verbs", async () => {
    await setLanguage("ru");
    expect(historySourceLabel({ source: "sync", reason: "sync", client: "Laptop (Ann)" }, t)).toBe("С устройства Laptop (Ann)");
    expect(historySourceLabel({ source: "sync", reason: "merge", client: "Desktop" }, t)).toBe("Слияние с устройством Desktop");
    expect(historySourceLabel({ source: "sync", reason: "before-sync" }, t)).toBe("До синхронизации");
    expect(historySourceLabel({ source: "sync" }, t)).toBe("Синхронизация");
  });

  it("leaves this device's own and an AI app's labels as they were", async () => {
    await setLanguage("en");
    expect(historySourceLabel({ source: "app" }, t)).toBe("You");
    expect(historySourceLabel({ source: "mcp", client: "Claude" }, t)).toBe("AI app (Claude)");
    expect(historySourceLabel({ source: "mcp" }, t)).toBe("AI app");
  });
});
