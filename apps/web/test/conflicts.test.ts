import { describe, expect, it } from "vitest";
import { conflictSource } from "../src/lib/conflicts";

/** D43: where a conflict copy came from, as its name says (no time where the tool writes none). */
describe("conflictSource", () => {
  it("Dropbox: a person or computer and a date, never a time or \"time on\"", () => {
    const text = conflictSource({ tool: "dropbox", device: "Ann", at: "2026-11-21" });
    expect(text).toMatch(/^Dropbox, Ann's copy, /);
    expect(text).toContain("2026");
    expect(text).not.toContain("time on");
    expect(text).not.toMatch(/\d{1,2}:\d{2}/);
  });

  it("Syncthing: the device's own clock, labelled as such", () => {
    const text = conflictSource({ tool: "syncthing", device: "ABCDEFG", at: "2026-11-22T14:30:05" });
    expect(text).toMatch(/^Syncthing ABCDEFG, /);
    expect(text).toContain("(time on ABCDEFG)");
  });

  it("a Yandex Disk copy (#f5n87bfd): the computer it came from, no date (the name has none)", () => {
    expect(conflictSource({ tool: "yandex", device: "LAPTOP-RU" })).toBe("Yandex Disk, from computer LAPTOP-RU");
    expect(conflictSource({ tool: "yandex" })).toBe("Yandex Disk");
  });

  it("a date without a time is never labelled with a device's clock", () => {
    expect(conflictSource({ tool: "nextcloud", device: "ann", at: "2026-11-22" })).not.toContain("time on");
    expect(conflictSource({ tool: "nextcloud", at: "2026-11-22T14:30:05" })).not.toContain("time on");
  });

  it("Gumply Sync: the tool and the device from the name, with the time in UTC (§13.3 U6)", () => {
    const text = conflictSource({ tool: "gumply", device: "Laptop", at: "2026-12-08T10:15:00" });
    expect(text).toMatch(/^Gumply Sync Laptop, /);
    expect(text).toContain("(UTC)");
    expect(text).not.toContain("time on");
    expect(conflictSource({ tool: "gumply", at: "2026-12-08T10:15:00" })).toMatch(/^Gumply Sync, /);
  });
});
