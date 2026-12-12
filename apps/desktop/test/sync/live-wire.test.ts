import { describe, expect, it } from "vitest";
import { decodeLiveMessage, encodeLiveMessage, LIVE_JOIN, LIVE_UPDATE_OUT } from "@gumply/sync-engine/live/live-wire";

describe("live wire format (§15.3.1)", () => {
  it("round-trips a control message with no body", () => {
    const bytes = encodeLiveMessage(LIVE_JOIN, { vault: "v", fileId: "f" });
    expect(bytes[0]).toBe(LIVE_JOIN);
    expect(new DataView(bytes.buffer).getUint32(1)).toBe(new TextEncoder().encode(JSON.stringify({ vault: "v", fileId: "f" })).length);
    const decoded = decodeLiveMessage(bytes);
    expect(decoded.type).toBe(LIVE_JOIN);
    expect(decoded.header).toEqual({ vault: "v", fileId: "f" });
    expect(decoded.body).toBeUndefined();
  });

  it("round-trips a frame body byte for byte", () => {
    const body = new Uint8Array([2, 0, 0, 0, 1, 9, 9]);
    const decoded = decodeLiveMessage(encodeLiveMessage(LIVE_UPDATE_OUT, { index: 3 }, body));
    expect(decoded.header).toEqual({ index: 3 });
    expect(Array.from(decoded.body ?? [])).toEqual(Array.from(body));
  });

  it("is UTF-8 length-prefixed (non-ASCII header)", () => {
    const bytes = encodeLiveMessage(LIVE_JOIN, { note: "привет" });
    expect(decodeLiveMessage(bytes).header).toEqual({ note: "привет" });
  });

  it("rejects a short message, a truncated header and bad JSON", () => {
    expect(() => decodeLiveMessage(new Uint8Array(4))).toThrow(/short/);
    const full = encodeLiveMessage(LIVE_JOIN, { vault: "v" });
    expect(() => decodeLiveMessage(full.slice(0, full.length - 1))).toThrow(/short/);
    const bad = new Uint8Array(full);
    bad.set(new TextEncoder().encode("nope}"), 5);
    expect(() => decodeLiveMessage(bad)).toThrow(/bad live message header/);
  });

  it("rejects an invalid type", () => {
    expect(() => encodeLiveMessage(0, {})).toThrow(/type/);
    expect(() => encodeLiveMessage(256, {})).toThrow(/type/);
  });
});
