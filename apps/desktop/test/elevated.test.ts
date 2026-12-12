import { describe, expect, it } from "vitest";
import { windowsElevated } from "../src/elevated.js";

// `whoami /groups /fo csv /nh`: the token's mandatory label is one of its rows.
const row = (sid: string, name: string) => `"Mandatory Label\\\\${name}","Label","${sid}",""\r\n`;
const groups = (label: string) => `"Everyone","Well-known group","S-1-1-0","Mandatory group, Enabled by default, Enabled group"\r\n${label}`;

describe("running as administrator on Windows (#4agaezh5)", () => {
  it("a High or System label is elevated; Medium is a normal launch", async () => {
    expect(await windowsElevated({ platform: "win32", run: async () => groups(row("S-1-16-12288", "High Mandatory Level")) })).toBe(true);
    expect(await windowsElevated({ platform: "win32", run: async () => groups(row("S-1-16-16384", "System Mandatory Level")) })).toBe(true);
    expect(await windowsElevated({ platform: "win32", run: async () => groups(row("S-1-16-8192", "Medium Mandatory Level")) })).toBe(false);
  });

  it("can't tell: whoami failed or printed no label; never asked off Windows", async () => {
    expect(await windowsElevated({ platform: "win32", run: async () => { throw new Error("ENOENT"); } })).toBeNull();
    expect(await windowsElevated({ platform: "win32", run: async () => groups("") })).toBeNull();
    let asked = false;
    expect(await windowsElevated({ platform: "linux", run: async () => { asked = true; return ""; } })).toBeNull();
    expect(asked).toBe(false);
  });
});
