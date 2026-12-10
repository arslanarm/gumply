import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserAuth,
  buildAuthorizeUrl,
  codeChallengeS256,
  type BrowserSession,
  type PersistedSession,
} from "../src/lib/browser-auth.js";
import { createIndexedDbTokenStore, createMemoryTokenStore } from "../src/lib/browser-token-store.js";

/** B8 step 1: PKCE, redirect callback, refresh, and what the stores hold. */

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

const ISSUER = "https://auth.test";
const CLIENT = "client";

async function makeIssuer() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const state = {
    idTokenNonce: null as string | null,
    idTokenIssuer: ISSUER,
    idTokenAudience: CLIENT,
    useWrongKey: false,
    usedRefresh: new Set<string>(),
    tokenCalls: 0,
  };
  const signIdToken = async (nonce: string, wrongKey = false) => {
    const signer = wrongKey ? (await generateKeyPair("RS256")).privateKey : privateKey;
    return new SignJWT({ nonce })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(state.idTokenIssuer)
      .setAudience(state.idTokenAudience)
      .setSubject("user-1")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(signer);
  };
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return new Response(
        JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/jwks`,
        }),
        { status: 200 },
      );
    }
    if (url === `${ISSUER}/jwks`) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    if (url === `${ISSUER}/token`) {
      state.tokenCalls += 1;
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.get("grant_type") === "refresh_token") {
        const refresh = form.get("refresh_token") ?? "";
        if (state.usedRefresh.has(refresh)) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
        state.usedRefresh.add(refresh);
        const next = `refresh-${state.tokenCalls}`;
        return new Response(
          JSON.stringify({ access_token: `access-${state.tokenCalls}`, token_type: "Bearer", expires_in: 3600, refresh_token: next }),
          { status: 200 },
        );
      }
      const idToken = state.idTokenNonce === null ? null : await signIdToken(state.idTokenNonce, state.useWrongKey);
      return new Response(
        JSON.stringify({ access_token: "access-1", token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-0", ...(idToken ? { id_token: idToken } : {}) }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchImpl as unknown as typeof fetch);
  return { fetchImpl: fetchImpl as unknown as typeof fetch, state, signIdToken };
}

interface FlowOptions {
  sharedComputer?: boolean;
  wrongNonce?: boolean;
  wrongAudience?: boolean;
  wrongIssuer?: boolean;
  wrongKey?: boolean;
}

async function runFlow(options: FlowOptions = {}) {
  const issuer = await makeIssuer();
  issuer.state.idTokenAudience = options.wrongAudience ? "other-client" : CLIENT;
  issuer.state.idTokenIssuer = options.wrongIssuer ? "https://evil.test" : ISSUER;
  issuer.state.useWrongKey = options.wrongKey === true;
  const store = options.sharedComputer ? createMemoryTokenStore() : createMemoryTokenStore();
  const transient = new MemoryStorage();
  let authorizeUrl = "";
  const auth = new BrowserAuth({
    issuer: ISSUER,
    clientId: CLIENT,
    redirectUri: "https://app.test/auth/callback",
    store,
    transient,
    sharedComputer: options.sharedComputer,
    fetch: issuer.fetchImpl,
    navigate: (url) => {
      authorizeUrl = url;
    },
  });
  await auth.signIn();
  const parsed = new URL(authorizeUrl);
  issuer.state.idTokenNonce = options.wrongNonce ? "wrong" : parsed.searchParams.get("nonce")!;
  const state = parsed.searchParams.get("state")!;
  const session = await auth.handleCallback(`?code=abc&state=${state}`);
  return { auth, store, session, authorizeUrl, issuer, transient };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("B8: browser PKCE", () => {
  it("matches RFC 7636's S256 test vector", async () => {
    expect(await codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("builds an authorize URL; shared mode asks for no offline_access", () => {
    const base = {
      clientId: CLIENT,
      redirectUri: "https://app.test/auth/callback",
      state: "state",
      nonce: "nonce",
      codeChallenge: "challenge",
    };
    const normal = new URL(buildAuthorizeUrl(`${ISSUER}/authorize`, { ...base, scopes: ["openid", "offline_access"] }));
    expect(normal.searchParams.get("code_challenge_method")).toBe("S256");
    expect(normal.searchParams.get("scope")).toContain("offline_access");
    expect(normal.searchParams.get("prompt")).toBe("consent");
    const shared = new URL(buildAuthorizeUrl(`${ISSUER}/authorize`, { ...base, scopes: ["openid"] }));
    expect(shared.searchParams.get("scope")).not.toContain("offline_access");
    expect(shared.searchParams.get("prompt")).toBeNull();
  });
});

describe("B8: the redirect callback", () => {
  it("stores only identity + refresh token; the access token stays in memory", async () => {
    const { session, store, transient } = await runFlow();
    expect(session).toMatchObject({ accountId: "user-1", accessToken: "access-1", refreshToken: "refresh-0" });
    const persisted = (await store.load()) as PersistedSession & { accessToken?: unknown; expiresAt?: unknown };
    expect(persisted).toMatchObject({ accountId: "user-1", refreshToken: "refresh-0" });
    expect(persisted.accessToken).toBeUndefined();
    expect(persisted.expiresAt).toBeUndefined();
    expect(transient.getItem("gumply:oidc-attempt")).toBeNull();
  });

  it("shared computer keeps no refresh token anywhere", async () => {
    const { session, store, authorizeUrl } = await runFlow({ sharedComputer: true });
    expect(new URL(authorizeUrl).searchParams.get("scope")).not.toContain("offline_access");
    expect((session as BrowserSession).refreshToken).toBeUndefined();
    expect((await store.load())?.refreshToken).toBeUndefined();
  });

  it("rejects a state mismatch (and clears the attempt)", async () => {
    const store = createMemoryTokenStore();
    const transient = new MemoryStorage();
    const manager = await makeIssuer();
    transient.setItem("gumply:oidc-attempt", JSON.stringify({ state: "a", nonce: "n", verifier: "v", redirectUri: "https://app.test/auth/callback" }));
    const auth = new BrowserAuth({ issuer: ISSUER, clientId: CLIENT, redirectUri: "https://app.test/auth/callback", store, transient, fetch: manager.fetchImpl });
    await expect(auth.handleCallback("?code=x&state=b")).rejects.toMatchObject({ code: "state_mismatch" });
    expect(transient.getItem("gumply:oidc-attempt")).toBeNull();
  });

  it("rejects a wrong nonce, audience, issuer or signing key", async () => {
    await expect(runFlow({ wrongNonce: true })).rejects.toMatchObject({ code: "nonce_mismatch" });
    await expect(runFlow({ wrongAudience: true })).rejects.toMatchObject({ code: "id_token_invalid" });
    await expect(runFlow({ wrongIssuer: true })).rejects.toMatchObject({ code: "id_token_invalid" });
    await expect(runFlow({ wrongKey: true })).rejects.toMatchObject({ code: "id_token_invalid" });
  });

  it("requires the discovery issuer to match exactly", async () => {
    const manager = await makeIssuer();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes(".well-known")) {
        return new Response(JSON.stringify({ issuer: "https://other.test", authorization_endpoint: `${ISSUER}/a`, token_endpoint: `${ISSUER}/t`, jwks_uri: `${ISSUER}/j` }), { status: 200 });
      }
      return manager.fetchImpl(input);
    });
    const auth = new BrowserAuth({ issuer: ISSUER, clientId: CLIENT, redirectUri: "https://app.test/auth/callback", store: createMemoryTokenStore(), fetch: fetchImpl as unknown as typeof fetch });
    await expect(auth.discover()).rejects.toMatchObject({ code: "issuer_mismatch" });
  });
});

describe("B8: refresh and storage", () => {
  it("rotates the refresh token, keeps the access token in memory, and keeps the session on a transient error", async () => {
    const issuer = await makeIssuer();
    const persisted: PersistedSession = { issuer: ISSUER, clientId: CLIENT, accountId: "user-1", refreshToken: "refresh-0" };
    const store = createMemoryTokenStore(persisted);
    const auth = new BrowserAuth({ issuer: ISSUER, clientId: CLIENT, redirectUri: "https://app.test/auth/callback", store, fetch: issuer.fetchImpl, now: () => 1_000 });
    const refreshed = await auth.refresh();
    expect(refreshed).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1", expiresAt: 1_000 + 3_600_000 });
    expect((await store.load())?.refreshToken).toBe("refresh-1");

    // A 500 is transient: the session stays.
    const failing = new BrowserAuth({
      issuer: ISSUER,
      clientId: CLIENT,
      redirectUri: "https://app.test/auth/callback",
      store,
      fetch: (async (input: RequestInfo | URL) => (String(input).endsWith("/token") ? new Response("{}", { status: 500 }) : issuer.fetchImpl(input))) as unknown as typeof fetch,
    });
    await expect(failing.refresh()).rejects.toMatchObject({ code: "refresh_transient" });
    expect(await store.load()).not.toBeNull();
  });

  it("serializes concurrent refreshes across tabs (rotating tokens)", async () => {
    const issuer = await makeIssuer();
    const persisted: PersistedSession = { issuer: ISSUER, clientId: CLIENT, accountId: "user-1", refreshToken: "refresh-0" };
    const store = createMemoryTokenStore(persisted);
    let tail: Promise<unknown> = Promise.resolve();
    vi.stubGlobal("navigator", {
      locks: {
        request: (_name: string, run: () => Promise<unknown>) => {
          const next = tail.then(run, run);
          tail = next.catch(() => undefined);
          return next;
        },
      },
    });
    const make = () => new BrowserAuth({ issuer: ISSUER, clientId: CLIENT, redirectUri: "https://app.test/auth/callback", store, fetch: issuer.fetchImpl });
    const [a, b] = await Promise.all([make().refresh(), make().refresh()]);
    expect(a.accessToken).toBeTruthy();
    expect(b.accessToken).toBeTruthy();
    expect((await store.load())?.refreshToken).toBe(`refresh-${issuer.state.tokenCalls}`);
  });

  it("the IndexedDB store holds the persisted session without an access token", async () => {
    const rows = new Map<string, unknown>();
    vi.stubGlobal("indexedDB", {
      open: () => {
        const request: Record<string, unknown> = {};
        const db = {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => undefined,
          transaction: () => {
            const tx: Record<string, unknown> = {};
            const store = {
              get: (key: string) => {
                const get: Record<string, unknown> = {};
                queueMicrotask(() => {
                  get.result = rows.get(key);
                  (get.onsuccess as (() => void) | undefined)?.();
                });
                return get;
              },
              put: (value: unknown, key: string) => rows.set(key, value),
              delete: (key: string) => rows.delete(key),
            };
            tx.objectStore = () => store;
            queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            return tx;
          },
        };
        queueMicrotask(() => {
          request.result = db;
          (request.onsuccess as (() => void) | undefined)?.();
        });
        return request;
      },
    });
    const store = createIndexedDbTokenStore("test-auth");
    const session: PersistedSession = { issuer: ISSUER, clientId: CLIENT, accountId: "u", refreshToken: "r" };
    await store.save(session);
    expect(await store.load()).toEqual(session);
    expect(Object.keys(rows.get("current") as object)).not.toContain("accessToken");
    await store.clear();
    expect(await store.load()).toBeNull();
  });
});
