import { describe, expect, it } from "vitest";
import { carryLivePage, deviceColor, learnAwarenessPeers, liveWithText, rememberedLivePageState, rememberedPeers, rememberLivePageState, rememberPeers } from "../src/editor/live/live-presence-core.js";
import { setLanguage, t } from "../src/i18n/index.js";

describe("L-U1 presence text and colours", () => {
  it("names one device and counts the rest, in en and ru", async () => {
    const en = (key: any, args: any) => t(key, args);
    await setLanguage("en");
    expect(liveWithText([], en)).toBeNull();
    expect(liveWithText([{ id: "a", name: "" }], en)).toBe("Live with another device");
    expect(liveWithText([{ id: "x", name: "" }, { id: "a", name: "Laptop" }], en)).toBe("Live with Laptop and 1 more");
    expect(liveWithText([{ id: "a", name: "Laptop" }, { id: "x", name: "" }], en)).toBe("Live with Laptop and 1 more");
    expect(liveWithText([{ id: "a", name: "Laptop" }, { id: "x", name: "" }, { id: "y", name: "" }], en)).toBe("Live with Laptop and 2 more");
    expect(liveWithText([{ id: "a", name: "Laptop" }], en)).toBe("Live with Laptop");
    expect(liveWithText([{ id: "a", name: "Laptop" }, { id: "b", name: "Desktop" }, { id: "c", name: "Phone" }], en)).toBe("Live with Laptop and 2 more");
    await setLanguage("ru");
    const ru = (key: any, args: any) => t(key, args);
    expect(liveWithText([{ id: "a", name: "" }], ru)).toBe("Сейчас здесь другое устройство");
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

describe("L-U1 awareness peer learning", () => {
  it("leaves existing client ids alone when a third device updates", () => {
    const names = new Map<number, string>([[2, "Laptop B"]]);
    const colors = new Map<number, string>([[2, deviceColor("Laptop B")]]);
    learnAwarenessPeers(new Set([2]), [2, 3], "Laptop C", "Laptop C", names, colors);
    expect(names.get(2)).toBe("Laptop B");
    expect(colors.get(2)).toBe(deviceColor("Laptop B"));
    expect(names.get(3)).toBe("Laptop C");
    expect(colors.get(3)).toBe(deviceColor("Laptop C"));
  });
});

describe("#kzkvfbg7: a live page that takes a new id", () => {
  it("keeps its live state and peers under the new id, and says so to what shows them", () => {
    const shared = globalThis as unknown as { window?: EventTarget };
    const had = shared.window;
    const target = new EventTarget();
    shared.window = target;
    try {
      const told: Array<{ type: string; pageId: unknown }> = [];
      for (const type of ["gumply:live-page-state", "gumply:live-peers"]) {
        target.addEventListener(type, (event) => told.push({ type, pageId: (event as CustomEvent<{ pageId?: unknown }>).detail.pageId }));
      }
      rememberLivePageState("Old", { active: true, offline: false, readOnly: false });
      rememberPeers("Old", [{ id: "a", name: "Laptop" }]);
      carryLivePage("Old", "New");
      expect(rememberedLivePageState("New").active).toBe(true);
      expect(rememberedPeers("New")).toEqual([{ id: "a", name: "Laptop" }]);
      // The old id isn't live any more: a page made later under it is another page.
      expect(rememberedLivePageState("Old").active).toBe(false);
      expect(rememberedPeers("Old")).toEqual([]);
      expect(told).toEqual([{ type: "gumply:live-page-state", pageId: "New" }, { type: "gumply:live-peers", pageId: "New" }]);
    } finally {
      shared.window = had;
    }
  });
});
