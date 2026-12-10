import { afterEach, describe, expect, it } from "vitest";
import { HISTORY_REASONS, HISTORY_SOURCES, type HistoryReason as ServerReason, type HistorySource as ServerSource } from "../../server/src/history.js";
import type { HistoryReason, HistorySource } from "../src/api/client.js";
import { historyReasonNote, historySourceLabel } from "../src/lib/history-source-label.js";
import { setLanguage, t } from "../src/i18n/index.js";

// The web's History types must stay equal to the server's (typecheck fails otherwise): the raw
// `history.source.sync` key shipped because the web union had silently fallen behind.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sourcesMatch: Same<HistorySource, ServerSource> = true;
const reasonsMatch: Same<HistoryReason, ServerReason> = true;

describe("History labels cover every server source and reason (#9cdwggcy)", () => {
  afterEach(async () => {
    await setLanguage("en");
  });

  it("the web types equal the server's", () => {
    expect([sourcesMatch, reasonsMatch]).toEqual([true, true]);
  });

  for (const language of ["en", "ru"] as const) {
    it(`no source or reason renders as a raw message key (${language})`, async () => {
      await setLanguage(language);
      const raw = /^history\.|\{\{/;
      for (const source of HISTORY_SOURCES) {
        for (const reason of [undefined, ...HISTORY_REASONS]) {
          for (const client of [undefined, "Laptop (Ann)"]) {
            const item = { source, ...(reason ? { reason } : {}), ...(client ? { client } : {}) };
            const label = historySourceLabel(item, t);
            expect(label, JSON.stringify(item)).not.toMatch(raw);
            expect(label.trim(), JSON.stringify(item)).not.toBe("");
          }
        }
      }
      for (const reason of HISTORY_REASONS) {
        const note = historyReasonNote(reason, t);
        if (note !== null) expect(note, reason).not.toMatch(raw);
      }
    });
  }
});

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
    // #8f59xcxa: a live session's version names the devices it was edited with.
    expect(historySourceLabel({ source: "sync", reason: "live", client: "Desktop, Laptop (Ann)" }, t)).toBe("Live with Desktop, Laptop (Ann)");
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
    expect(historySourceLabel({ source: "sync", reason: "live", client: "Desktop" }, t)).toBe("Совместная правка с устройством Desktop");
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
