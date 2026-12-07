import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertCallbackState,
  assertIdTokenNonce,
  buildAuthorizeUrl,
  codeChallengeS256,
  createPkce,
  sameSecret,
  startLoopback,
  type StoredSession,
} from "../src/sync-auth.js";
import { SafeStorageTokenStore, type SafeStorageLike } from "../src/sync-token-store.js";

const SESSION: StoredSession = {
  issuer: "https://auth.example",
  clientId: "gumply-desktop",
  accountId: "account-ada",
  accessToken: "access-token-value-that-must-not-be-plain",
  refreshToken: "refresh-token-value",
  idToken: "id-token-value",
  expiresAt: 1_900_000_000_000,
};

function fakeSafeStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(`sealed:${text}`, "utf8"),
    decryptString: (buffer) => {
      const text = buffer.toString("utf8");
      if (!text.startsWith("sealed:")) throw new Error("bad ciphertext");
      return text.slice("sealed:".length);
    },
  };
}

describe("PKCE", () => {
  it("matches the RFC 7636 S256 example", () => {
    expect(codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("generates a 43-character verifier and its matching challenge", () => {
    const pkce = createPkce();
    expect(pkce.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pkce.challenge).toBe(codeChallengeS256(pkce.verifier));
    expect(createPkce().verifier).not.toBe(pkce.verifier);
  });
});

describe("state and nonce", () => {
  it("refuses a state mismatch", () => {
    expect(() => assertCallbackState("expected", "other")).toThrow(/state_mismatch/);
    expect(() => assertCallbackState("expected", undefined)).toThrow(/state_mismatch/);
    expect(() => assertCallbackState("expected", "expected")).not.toThrow();
    expect(sameSecret("a", "a")).toBe(true);
    expect(sameSecret("a", "b")).toBe(false);
  });

  it("refuses a nonce mismatch", () => {
    expect(() => assertIdTokenNonce("nonce-1", "nonce-2")).toThrow(/nonce_mismatch/);
    expect(() => assertIdTokenNonce("nonce-1", undefined)).toThrow(/nonce_mismatch/);
    expect(() => assertIdTokenNonce("nonce-1", "nonce-1")).not.toThrow();
  });

  it("builds an authorize URL with PKCE, state, nonce and the loopback redirect", () => {
    const url = new URL(
      buildAuthorizeUrl("https://auth.example/authorize", {
        clientId: "gumply-desktop",
        redirectUri: "http://127.0.0.1:49152/callback",
        scopes: ["openid", "offline_access"],
        state: "the-state",
        nonce: "the-nonce",
        codeChallenge: "the-challenge",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://auth.example/authorize");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("gumply-desktop");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:49152/callback");
    expect(url.searchParams.get("scope")).toBe("openid offline_access");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("state")).toBe("the-state");
    expect(url.searchParams.get("nonce")).toBe("the-nonce");
    expect(url.searchParams.get("code_challenge")).toBe("the-challenge");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });
});

describe("loopback listener", () => {
  it("takes one callback on 127.0.0.1 and closes", async () => {
    const loopback = await startLoopback();
    try {
      expect(loopback.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      const response = await fetch(`${loopback.redirectUri}?code=abc&state=xyz`);
      expect(response.status).toBe(200);
      await expect(loopback.waitForCallback()).resolves.toEqual({ code: "abc", state: "xyz", error: undefined });
    } finally {
      await loopback.close();
    }
  });

  it("reports an authorization error from the callback", async () => {
    const loopback = await startLoopback();
    try {
      await fetch(`${loopback.redirectUri}?error=access_denied&state=xyz`);
      await expect(loopback.waitForCallback()).resolves.toMatchObject({ error: "access_denied", state: "xyz" });
    } finally {
      await loopback.close();
    }
  });
});

describe("SafeStorageTokenStore", () => {
  it("round-trips a session and never writes a token in clear", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-token-"));
    try {
      const file = join(dir, "sync-session.json");
      const store = new SafeStorageTokenStore(file, fakeSafeStorage());

      await store.save(SESSION);
      expect(await store.load()).toEqual(SESSION);

      const raw = await readFile(file, "utf8");
      expect(raw).not.toContain(SESSION.accessToken);
      expect(raw).not.toContain(SESSION.refreshToken);

      await store.clear();
      expect(await store.load()).toBeNull();
      await expect(store.clear()).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("treats an undecryptable file as no session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-token-"));
    try {
      const file = join(dir, "sync-session.json");
      const store = new SafeStorageTokenStore(file, fakeSafeStorage());
      await store.save(SESSION);

      const broken = new SafeStorageTokenStore(file, {
        ...fakeSafeStorage(),
        decryptString: () => {
          throw new Error("wrong key");
        },
      });
      await expect(broken.load()).resolves.toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses to save when the OS store is unavailable", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-token-"));
    try {
      const store = new SafeStorageTokenStore(join(dir, "sync-session.json"), fakeSafeStorage(false));
      await expect(store.save(SESSION)).rejects.toThrow(/unavailable/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
