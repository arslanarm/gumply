import { describe, expect, it } from "vitest";
import {
  DEV_DEFAULT_CLIENT_ID,
  PRODUCTION_SYNC_CONFIG,
  plainTextStoreAllowed,
  resolveSyncConfig,
  syncConfigured,
  syncDisabledLogLine,
} from "../../src/sync/server-config.js";

describe("L1 sync server config", () => {
  it("packaged builds use the built-in production values and ignore env overrides", () => {
    const config = resolveSyncConfig({
      isDev: false,
      env: {
        GUMPLY_SYNC_ISSUER: "https://evil.example",
        GUMPLY_SYNC_API_URL: "https://evil.example",
        GUMPLY_SYNC_CLIENT_ID: "dev-client",
        GUMPLY_SYNC_RESOURCE: "https://evil.example",
      },
    });
    expect(config).toEqual({ ...PRODUCTION_SYNC_CONFIG });
    expect(config.issuer).toBe("https://auth.gumply.plony.kz");
    expect(config.apiUrl).toBe("https://gumply.plony.kz");
    expect(config.clientId).toBe(PRODUCTION_SYNC_CONFIG.clientId);
  });

  it("dev honours the GUMPLY_SYNC_* env overrides", () => {
    const config = resolveSyncConfig({
      isDev: true,
      env: {
        GUMPLY_SYNC_ISSUER: "https://issuer.test",
        GUMPLY_SYNC_API_URL: "https://api.test",
        GUMPLY_SYNC_CLIENT_ID: "client-test",
        GUMPLY_SYNC_RESOURCE: "https://api.test",
      },
    });
    expect(config).toEqual({
      issuer: "https://issuer.test",
      apiUrl: "https://api.test",
      clientId: "client-test",
      resource: "https://api.test",
    });
  });

  it("dev keeps its default client id when the env does not name one", () => {
    const config = resolveSyncConfig({ isDev: true, env: { GUMPLY_SYNC_ISSUER: "https://issuer.test" } });
    expect(config.clientId).toBe(DEV_DEFAULT_CLIENT_ID);
    expect(syncConfigured(config)).toBe(true);
  });

  it("packaged builds resolve sync enabled now that a client id is set", () => {
    const config = resolveSyncConfig({ isDev: false, env: {} });
    expect(config.clientId).toBe("403246021825593348");
    expect(syncConfigured(config)).toBe(true);
  });

  it("an empty client id still disables sync", () => {
    expect(syncConfigured({ ...PRODUCTION_SYNC_CONFIG, clientId: "" })).toBe(false);
  });

  it("an empty client id logs the missing-client-id line", () => {
    expect(syncDisabledLogLine({ ...PRODUCTION_SYNC_CONFIG, clientId: "" })).toBe("sync: disabled (no client id)");
    expect(syncDisabledLogLine(PRODUCTION_SYNC_CONFIG)).toBe("sync: disabled (incomplete server config)");
  });

  it("packaged builds never allow the plain-text store; dev does when asked", () => {
    expect(plainTextStoreAllowed(false, { GUMPLY_SYNC_PASSWORD_STORE: "basic" })).toBe(false);
    expect(plainTextStoreAllowed(true, { GUMPLY_SYNC_PASSWORD_STORE: "basic" })).toBe(true);
    expect(plainTextStoreAllowed(true, {})).toBe(false);
  });
});
