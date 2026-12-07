import { describe, expect, it } from "vitest";
import { isTrustedSyncSender, validateSyncCommand } from "../src/sync-bridge-core.js";

describe("sync bridge command allowlist", () => {
  it("accepts the link commands and normalises the code", () => {
    expect(validateSyncCommand("link.start", undefined)).toEqual({ command: "link.start", args: {} });
    expect(validateSyncCommand("link.approve", {})).toEqual({ command: "link.approve", args: {} });
    expect(validateSyncCommand("link.reject", {})).toEqual({ command: "link.reject", args: {} });
    expect(validateSyncCommand("link.cancel", {})).toEqual({ command: "link.cancel", args: {} });
    expect(validateSyncCommand("link.typeCode", { code: "123 456" })).toEqual({
      command: "link.typeCode",
      args: { code: "123456" },
    });
  });

  it("rejects unknown commands, extra arguments and malformed codes", () => {
    expect(() => validateSyncCommand("link.anything", {})).toThrow();
    expect(() => validateSyncCommand("evil", {})).toThrow();
    expect(() => validateSyncCommand("link.start", { key: "x" })).toThrow();
    expect(() => validateSyncCommand("link.typeCode", { code: "12345" })).toThrow();
    expect(() => validateSyncCommand("link.typeCode", { code: "abcdef" })).toThrow();
    expect(() => validateSyncCommand("link.typeCode", { code: "123456", extra: 1 })).toThrow();
    expect(() => validateSyncCommand(42, {})).toThrow();
  });
});

describe("sync bridge sender check", () => {
  const main = { url: "http://127.0.0.1:4321/#/page" };
  it("accepts only the main frame at the app origin", () => {
    expect(isTrustedSyncSender({ senderFrame: main, mainFrame: main, allowedOrigin: "http://127.0.0.1:4321" })).toBe(true);
  });

  it("refuses a child frame, another origin, or a missing frame", () => {
    const child = { url: main.url };
    expect(isTrustedSyncSender({ senderFrame: child, mainFrame: main, allowedOrigin: "http://127.0.0.1:4321" })).toBe(false);
    expect(isTrustedSyncSender({ senderFrame: { url: "https://evil.example/" }, mainFrame: main, allowedOrigin: "http://127.0.0.1:4321" })).toBe(false);
    expect(isTrustedSyncSender({ senderFrame: null, mainFrame: main, allowedOrigin: "http://127.0.0.1:4321" })).toBe(false);
    expect(isTrustedSyncSender({ senderFrame: main, mainFrame: main, allowedOrigin: null })).toBe(false);
  });
});
