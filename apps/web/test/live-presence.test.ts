import { describe, expect, it } from "vitest";
import { deviceColor, liveWithText } from "../src/editor/live/live-presence-core.js";
import { setLanguage, t } from "../src/i18n/index.js";

describe("L-U1 presence text and colours", () => {
  it("names one device and counts the rest, in en and ru", async () => {
    const en = (key: any, args: any) => t(key, args);
    await setLanguage("en");
    expect(liveWithText([], en)).toBeNull();
    expect(liveWithText([{ id: "a", name: "Laptop" }], en)).toBe("Live with Laptop");
    expect(liveWithText([{ id: "a", name: "Laptop" }, { id: "b", name: "Desktop" }, { id: "c", name: "Phone" }], en)).toBe("Live with Laptop and 2 more");
    await setLanguage("ru");
    const ru = (key: any, args: any) => t(key, args);
    expect(liveWithText([{ id: "a", name: "Ноутбук" }], ru)).toBe("Сейчас здесь Ноутбук");
    expect(liveWithText([{ id: "a", name: "Ноутбук" }, { id: "b", name: "ПК" }], ru)).toBe("Сейчас здесь Ноутбук и ещё 1");
    await setLanguage("en");
  });

  it("gives a device the same colour every time", () => {
    expect(deviceColor("device-1")).toBe(deviceColor("device-1"));
    expect(deviceColor("device-1")).toMatch(/^#[0-9A-F]{6}$/i);
    expect(deviceColor("device-1")).not.toBe(deviceColor("laptop-1"));
  });
});
