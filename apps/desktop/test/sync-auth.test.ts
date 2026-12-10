import { mkdtemp, readFile, rm } from "node:fs/promises";
import { SignJWT, generateKeyPair } from "jose";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SyncAuth,
  assertCallbackState,
  assertIdTokenNonce,
  buildAuthorizeUrl,
  codeChallengeS256,
  createPkce,
  discover,
  sameSecret,
  startLoopback,
  type StoredSession,
  type TokenStore,
} from "../src/sync-auth.js";
import { SafeStorageTokenStore, type SafeStorageLike } from "../src/sync-token-store.js";
import { DESKTOP_CLIENT_ID, startTestIssuer } from "../e2e/support/oidc-issuer.js";

const SESSION: StoredSession = {
  issuer: "https://auth.example",
  clientId: "gumply-desktop",
  accountId: "account-ada",
  accessToken: "access-token-value-that-must-not-be-plain",
  refreshToken: "refresh-token-value",
  idToken: "id-token-value",
  expiresAt: 1_900_000_000_000,
};

function fakeSafeStorage(available = true, backend = "gnome_libsecret"): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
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
        resource: "https://sync-api.test",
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
    expect(url.searchParams.get("resource")).toBe("https://sync-api.test");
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

  it("answers 400 to a wrong state and keeps waiting for the real callback", async () => {
    const loopback = await startLoopback("/callback", "expected-state");
    try {
      const waiting = loopback.waitForCallback();
      const stray = await fetch(`${loopback.redirectUri}?code=stray&state=wrong`);
      expect(stray.status).toBe(400);
      const real = await fetch(`${loopback.redirectUri}?code=real&state=expected-state`);
      expect(real.status).toBe(200);
      await expect(waiting).resolves.toMatchObject({ code: "real", state: "expected-state" });
    } finally {
      await loopback.close();
    }
  });
});

describe("issuer validation", () => {
  const ISSUER = "https://auth.example";
  function discovery(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      ...overrides,
    };
  }
  function discoveryFetch(body: unknown): typeof fetch {
    return (async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  }

  it("refuses a non-loopback http issuer", () => {
    expect(
      () =>
        new SyncAuth({
          issuer: "http://auth.example",
          clientId: "c",
          openExternal: () => undefined,
          store: { load: async () => null, save: async () => undefined, clear: async () => undefined },
        }),
    ).toThrow(/insecure_issuer/);
  });

  it("compares the issuer exactly, not with a stripped trailing slash", async () => {
    await expect(discover(ISSUER, discoveryFetch(discovery({ issuer: `${ISSUER}/` })))).rejects.toThrow(/issuer_mismatch/);
  });

  it("refuses a plain-http endpoint on a non-loopback host", async () => {
    await expect(
      discover(ISSUER, discoveryFetch(discovery({ token_endpoint: "http://evil.example/token" }))),
    ).rejects.toThrow(/bad_discovery/);
  });

  it("allows http for a loopback issuer", async () => {
    const loopback = "http://127.0.0.1:9";
    const body = {
      issuer: loopback,
      authorization_endpoint: `${loopback}/authorize`,
      token_endpoint: `${loopback}/token`,
      jwks_uri: `${loopback}/jwks`,
    };
    await expect(discover(loopback, discoveryFetch(body))).resolves.toMatchObject({ tokenEndpoint: `${loopback}/token` });
  });
});

describe("session refresh", () => {
  const ISSUER = "https://auth.example";
  const NOW = 1_700_000_000_000;
  const EXPIRED: StoredSession = { ...SESSION, issuer: ISSUER, expiresAt: NOW - 1_000, refreshToken: "refresh-1" };

  function discoveryFetch(token: () => Promise<Response> | Response): typeof fetch {
    return (async (input: unknown) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url: string }).url;
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(
          JSON.stringify({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/authorize`,
            token_endpoint: `${ISSUER}/token`,
            jwks_uri: `${ISSUER}/jwks`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return token();
    }) as unknown as typeof fetch;
  }

  function authWith(store: TokenStore, doFetch: typeof fetch, resource?: string): SyncAuth {
    return new SyncAuth({
      issuer: ISSUER,
      clientId: "gumply-desktop",
      ...(resource ? { resource } : {}),
      openExternal: () => undefined,
      store,
      fetch: doFetch,
      now: () => NOW,
      callbackTimeoutMs: 1_000,
    });
  }

  function memoryStore(session: StoredSession): { store: TokenStore; get: () => StoredSession | null } {
    let current: StoredSession | null = session;
    return {
      store: {
        load: async () => current,
        save: async (next) => {
          current = next;
        },
        clear: async () => {
          current = null;
        },
      },
      get: () => current,
    };
  }

  it("keeps the session when the network is down (never signs out offline)", async () => {
    const { store, get } = memoryStore(EXPIRED);
    const auth = authWith(store, discoveryFetch(() => {
      throw new TypeError("fetch failed");
    }));
    await expect(auth.status()).resolves.toEqual({ signedIn: true, accountId: "account-ada" });
    await expect(auth.getAccessToken()).resolves.toBeNull();
    expect(get()).not.toBeNull();
  });

  it("keeps the session on a 5xx refresh", async () => {
    const { store, get } = memoryStore(EXPIRED);
    const auth = authWith(store, discoveryFetch(() => new Response("{}", { status: 503 })));
    await expect(auth.status()).resolves.toEqual({ signedIn: true, accountId: "account-ada" });
    await expect(auth.getAccessToken()).resolves.toBeNull();
    expect(get()).not.toBeNull();
  });

  it("clears the session on invalid_grant", async () => {
    const { store, get } = memoryStore(EXPIRED);
    const auth = authWith(
      store,
      discoveryFetch(
        () =>
          new Response(JSON.stringify({ error: "invalid_grant" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    await expect(auth.status()).resolves.toEqual({ signedIn: false });
    expect(get()).toBeNull();
  });

  it("clears the session on a 401 refresh", async () => {
    const { store, get } = memoryStore(EXPIRED);
    const auth = authWith(store, discoveryFetch(() => new Response("{}", { status: 401 })));
    await expect(auth.status()).resolves.toEqual({ signedIn: false });
    expect(get()).toBeNull();
  });

  it("accepts a refresh response without an id_token", async () => {
    const { store, get } = memoryStore(EXPIRED);
    const auth = authWith(
      store,
      discoveryFetch(
        () =>
          new Response(JSON.stringify({ access_token: "new-token", token_type: "Bearer", expires_in: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    await expect(auth.getAccessToken()).resolves.toBe("new-token");
    await expect(auth.status()).resolves.toEqual({ signedIn: true, accountId: "account-ada" });
    expect(get()?.accessToken).toBe("new-token");
  });

  it("clears the session when the refresh id_token is malformed", async () => {
    const { store, get } = memoryStore(EXPIRED);
    const auth = authWith(
      store,
      discoveryFetch(
        () =>
          new Response(
            JSON.stringify({ access_token: "a2", token_type: "Bearer", expires_in: 3600, id_token: "not-a-jwt" }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ),
    );
    await expect(auth.status()).resolves.toEqual({ signedIn: false });
    expect(get()).toBeNull();
  });

  it("keeps the session when the JWKS cannot be fetched during refresh", async () => {
    const { privateKey } = await generateKeyPair("RS256", { extractable: true });
    const idToken = await new SignJWT({ sub: "account-ada" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience("gumply-desktop")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
    const { store, get } = memoryStore(EXPIRED);
    const doFetch = (async (input: unknown) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url: string }).url;
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(
          JSON.stringify({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/authorize`,
            token_endpoint: `${ISSUER}/token`,
            // Loopback HTTP is allowed by the client, but nothing listens here.
            jwks_uri: "http://127.0.0.1:1/jwks",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ access_token: "a2", token_type: "Bearer", expires_in: 3600, id_token: idToken }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const auth = authWith(store, doFetch);
    await expect(auth.status()).resolves.toEqual({ signedIn: true, accountId: "account-ada" });
    await expect(auth.getAccessToken()).resolves.toBeNull();
    expect(get()).not.toBeNull();
  });

  it("sends the RFC 8707 resource indicator on the refresh grant", async () => {
    let body = "";
    const { store } = memoryStore(EXPIRED);
    const doFetch = (async (input: unknown, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url: string }).url;
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(
          JSON.stringify({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/authorize`,
            token_endpoint: `${ISSUER}/token`,
            jwks_uri: `${ISSUER}/jwks`,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      body = typeof init?.body === "string" ? init.body : "";
      return new Response(JSON.stringify({ access_token: "a2", token_type: "Bearer", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    const auth = authWith(store, doFetch, "https://sync-api.test");
    await expect(auth.getAccessToken()).resolves.toBe("a2");
    expect(body).toContain("grant_type=refresh_token");
    expect(body).toContain(`resource=${encodeURIComponent("https://sync-api.test")}`);
  });

  it("shares one refresh between concurrent callers", async () => {
    let calls = 0;
    const { store } = memoryStore(EXPIRED);
    const auth = authWith(
      store,
      discoveryFetch(async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Response(JSON.stringify({ access_token: "shared-token", token_type: "Bearer", expires_in: 3600 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const [a, b] = await Promise.all([auth.getAccessToken(), auth.getAccessToken()]);
    expect([a, b]).toEqual(["shared-token", "shared-token"]);
    expect(calls).toBe(1);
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

  it("refuses Linux's basic_text fallback unless plain text is explicitly allowed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-token-"));
    try {
      const file = join(dir, "sync-session.json");
      const backend = fakeSafeStorage(true, "basic_text");
      await expect(new SafeStorageTokenStore(file, backend, () => undefined, { platform: "linux" }).save(SESSION)).rejects.toThrow(
        /storage_unavailable/,
      );
      await expect(
        new SafeStorageTokenStore(file, backend, () => undefined, { platform: "linux", allowPlainText: true }).save(SESSION),
      ).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("logs which keychain check failed and never a token", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-token-"));
    try {
      const file = join(dir, "sync-session.json");
      const lines: string[] = [];
      const store = new SafeStorageTokenStore(file, fakeSafeStorage(true, "basic_text"), (code) => lines.push(code), { platform: "linux" });
      await expect(store.save(SESSION)).rejects.toThrow(/storage_unavailable/);
      const log = lines.join("\n");
      expect(log).toContain("storage_unavailable: isEncryptionAvailable=true backend=basic_text");
      expect(log).not.toContain(SESSION.accessToken);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not ask for the Linux-only backend on macOS or Windows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-sync-token-"));
    try {
      const file = join(dir, "sync-session.json");
      const backend: SafeStorageLike = {
        isEncryptionAvailable: () => true,
        encryptString: (text) => Buffer.from(`sealed:${text}`, "utf8"),
        decryptString: (buffer) => buffer.toString("utf8").slice("sealed:".length),
        getSelectedStorageBackend: () => {
          throw new Error("getSelectedStorageBackend is Linux-only and must not be called");
        },
      };
      await expect(new SafeStorageTokenStore(file, backend, () => undefined, { platform: "darwin" }).save(SESSION)).resolves.toBeUndefined();
      await expect(new SafeStorageTokenStore(file, backend, () => undefined, { platform: "win32" }).save(SESSION)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deferred refresh recovery (rc.4 report)", () => {
  const ISSUER = "https://auth.example";
  const NOW = 1_700_000_000_000;
  const EXPIRED: StoredSession = { ...SESSION, issuer: ISSUER, expiresAt: NOW - 1_000, refreshToken: "refresh-1" };

  const discovery = (tokenResponse: () => Response | Promise<Response>): typeof fetch =>
    (async (input: unknown) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as { url: string }).url;
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return tokenResponse();
    }) as unknown as typeof fetch;

  function make(save?: (next: StoredSession) => Promise<void>) {
    let current: StoredSession | null = { ...EXPIRED };
    const logs: string[] = [];
    let now = NOW;
    const store: TokenStore = {
      load: async () => current,
      save: async (next) => { if (save) await save(next); current = next; },
      clear: async () => { current = null; },
    };
    return { logs, store, now: () => now, advance: (ms: number) => { now += ms; }, current: () => current };
  }

  it("logs the reason and retries after backoff, without a restart", async () => {
    const h = make();
    let attempts = 0;
    const auth = new SyncAuth({
      issuer: ISSUER, clientId: "gumply-desktop", openExternal: () => undefined, store: h.store,
      now: h.now, log: (code) => h.logs.push(code),
      fetch: discovery(() => {
        attempts += 1;
        if (attempts === 1) throw new TypeError("fetch failed");
        return new Response(JSON.stringify({ access_token: "fresh", token_type: "Bearer", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    });
    await expect(auth.getAccessToken()).resolves.toBeNull();
    expect(h.logs).toContain("refresh_deferred:network");
    h.advance(31_000);
    await expect(auth.getAccessToken()).resolves.toBe("fresh");
    await expect(auth.status()).resolves.toMatchObject({ signedIn: true, accountId: "account-ada" });
  });

  it("an unparseable non-invalid_grant 400 is transient, not a sign-out", async () => {
    const h = make();
    const auth = new SyncAuth({
      issuer: ISSUER, clientId: "gumply-desktop", openExternal: () => undefined, store: h.store,
      now: h.now, log: (code) => h.logs.push(code),
      fetch: discovery(() => new Response("<html>bad proxy</html>", { status: 400 })),
    });
    await expect(auth.status()).resolves.toMatchObject({ signedIn: true });
    expect(h.current()).not.toBeNull();
    expect(h.logs).toContain("refresh_deferred:status_400");
  });

  it("three issuer refusals keep the session but ask for renewal", async () => {
    const h = make();
    const auth = new SyncAuth({
      issuer: ISSUER, clientId: "gumply-desktop", openExternal: () => undefined, store: h.store,
      now: h.now, log: (code) => h.logs.push(code),
      fetch: discovery(() => new Response(JSON.stringify({ error: "unauthorized_client" }), { status: 400, headers: { "content-type": "application/json" } })),
    });
    await auth.status();
    h.advance(11 * 60 * 1000);
    await auth.status();
    h.advance(11 * 60 * 1000);
    await expect(auth.status()).resolves.toMatchObject({ signedIn: true, needsRenewal: true });
    expect(h.current()).not.toBeNull();
    expect(h.logs.filter((line) => line === "refresh_deferred:unauthorized_client")).toHaveLength(3);
  });

  it("a long offline spell keeps the session and never signs out", async () => {
    const h = make();
    const auth = new SyncAuth({
      issuer: ISSUER, clientId: "gumply-desktop", openExternal: () => undefined, store: h.store,
      now: h.now, log: (code) => h.logs.push(code),
      fetch: discovery(() => { throw new TypeError("fetch failed"); }),
    });
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await expect(auth.status()).resolves.toMatchObject({ signedIn: true });
      h.advance(11 * 60 * 1000);
    }
    expect(h.current()).not.toBeNull();
    await expect(auth.status()).resolves.not.toMatchObject({ needsRenewal: true });
  });

  it("a user retry bypasses the backoff and recovers without a restart", async () => {
    const h = make();
    let online = false;
    const auth = new SyncAuth({
      issuer: ISSUER, clientId: "gumply-desktop", openExternal: () => undefined, store: h.store,
      now: h.now, log: (code) => h.logs.push(code),
      fetch: discovery(() => {
        if (!online) throw new TypeError("fetch failed");
        return new Response(JSON.stringify({ access_token: "fresh", token_type: "Bearer", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    });
    await expect(auth.getAccessToken()).resolves.toBeNull();
    online = true;
    auth.retry();
    await expect(auth.getAccessToken()).resolves.toBe("fresh");
  });

  it("a store.save failure is a deferred reason, not a signed-out session", async () => {
    const h = make(async () => { throw new Error("keyring locked"); });
    const auth = new SyncAuth({
      issuer: ISSUER, clientId: "gumply-desktop", openExternal: () => undefined, store: h.store,
      now: h.now, log: (code) => h.logs.push(code),
      fetch: discovery(() => new Response(JSON.stringify({ access_token: "fresh", token_type: "Bearer", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } })),
    });
    await expect(auth.getAccessToken()).resolves.toBeNull();
    expect(h.logs).toContain("refresh_deferred:store_failed");
    expect(h.current()).not.toBeNull();
    await expect(auth.status()).resolves.toMatchObject({ signedIn: true });
    h.advance(11 * 60 * 1000);
    await auth.status();
    h.advance(11 * 60 * 1000);
    await expect(auth.status()).resolves.toMatchObject({ signedIn: true, needsRenewal: true });
    expect(h.current()).not.toBeNull();
  });
});

class LoginCookies {
  private readonly jar = new Map<string, string>();
  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.jar.size > 0) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await fetch(input, { ...init, headers, redirect: "manual" });
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const eq = pair.indexOf("=");
      if (eq > 0) this.jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return response;
  }
}

async function completeLogin(issuerUrl: string, authorizeUrl: string, account: string): Promise<URL> {
  const cookies = new LoginCookies();
  const origin = new URL(issuerUrl).origin;
  let current = new URL(authorizeUrl);
  for (let step = 0; step < 8; step += 1) {
    const response = await cookies.fetch(current);
    const location = response.headers.get("location");
    if (!location) throw new Error(`interaction step ${step}: no redirect`);
    const next = new URL(location, issuerUrl);
    if (next.origin !== origin) return next;
    const uid = next.pathname.match(/^\/interaction\/([^/]+)/)?.[1];
    if (!uid) throw new Error(`unexpected ${next.pathname}`);
    const page = await (await cookies.fetch(next)).text();
    const prompt = page.includes('value="login"') ? "login" : "consent";
    const body = prompt === "login" ? `prompt=login&login=${encodeURIComponent(account)}` : "prompt=consent";
    const submitted = await cookies.fetch(next, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    const redirect = submitted.headers.get("location");
    if (!redirect) throw new Error(`${prompt} gave no redirect`);
    current = new URL(redirect, issuerUrl);
  }
  throw new Error("too many interaction steps");
}

describe("overlapping sign-ins", () => {
  it("a second click cancels the first; its superseded result is not an error", async () => {
    const issuer = await startTestIssuer();
    try {
      let current: StoredSession | null = null;
      const store: TokenStore = {
        load: async () => current,
        save: async (next) => { current = next; },
        clear: async () => { current = null; },
      };
      const urls: string[] = [];
      const logs: string[] = [];
      const auth = new SyncAuth({
        issuer: issuer.issuer,
        clientId: DESKTOP_CLIENT_ID,
        openExternal: async (url) => { urls.push(url); },
        store,
        log: (code) => logs.push(code),
        callbackTimeoutMs: 20_000,
      });
      const first = auth.signIn();
      await expect.poll(() => urls.length, { timeout: 10_000 }).toBe(1);
      const second = auth.signIn();
      await expect.poll(() => urls.length, { timeout: 10_000 }).toBe(2);

      const redirect2 = new URL(urls[1]!).searchParams.get("redirect_uri")!;
      const redirect1 = new URL(urls[0]!).searchParams.get("redirect_uri")!;
      expect(redirect1).not.toBe(redirect2);
      // The first loopback is closed by the cancellation.
      await expect(fetch(redirect1)).rejects.toBeTruthy();

      const callback = await completeLogin(issuer.issuer, urls[1]!, "account-ada");
      await fetch(callback);
      await expect(second).resolves.toMatchObject({ signedIn: true, accountId: "account-ada" });
      // The superseded attempt settles quietly; it never shows an error.
      await expect(first).resolves.toBeDefined();
      expect(logs).toContain("sign_in_superseded");
      expect(logs.some((line) => line.startsWith("sign_in_failed"))).toBe(false);
      expect(current).not.toBeNull();
    } finally {
      await issuer.close();
    }
  });
});
