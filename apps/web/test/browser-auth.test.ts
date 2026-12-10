import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { describe, expect, it, vi } from "vitest";
import {
  BrowserAuth,
  buildAuthorizeUrl,
  codeChallengeS256,
  type BrowserSession,
} from "../src/lib/browser-auth.js";
import { createMemoryTokenStore } from "../src/lib/browser-token-store.js";

/** B8 step 1: PKCE, the redirect callback, tokens and refresh, without localStorage. */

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

async function issuerFetch(state: { nonce?: string; tokens: { access: string; refresh?: string; idToken?: string } }) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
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
    if (url.endsWith("/token")) {
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (body.get("grant_type") === "refresh_token") {
        return new Response(JSON.stringify({ access_token: "access-2", token_type: "Bearer", expires_in: 3600, refresh_token: "refresh-2" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          access_token: "access-1",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "refresh-1",
          id_token: state.tokens.idToken,
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

describe("B8: browser PKCE", () => {
  it("matches RFC 7636's S256 test vector", async () => {
    expect(await codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("builds an authorize URL with S256, state and nonce", () => {
    const url = new URL(
      buildAuthorizeUrl("https://auth.test/authorize", {
        clientId: "client",
        redirectUri: "https://app.test/auth/callback",
        scopes: ["openid", "offline_access"],
        state: "state",
        nonce: "nonce",
        codeChallenge: "challenge",
      }),
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe("challenge");
    expect(url.searchParams.get("state")).toBe("state");
    expect(url.searchParams.get("nonce")).toBe("nonce");
    expect(url.searchParams.get("prompt")).toBe("consent");
  });
});

describe("B8: the redirect callback", () => {
  it("exchanges the code, verifies the id_token nonce and stores the session", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const fetchState = { tokens: { access: "access-1", refresh: "refresh-1" } as { idToken?: string } };
    const fetchImpl = await issuerFetch(fetchState);
    // jose's JWKS fetch goes through global fetch.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === `${ISSUER}/jwks`) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
        return fetchImpl(input, init);
      }),
    );

    let authorizeUrl = "";
    const store = createMemoryTokenStore();
    const transient = new MemoryStorage();
    const auth = new BrowserAuth({
      issuer: ISSUER,
      clientId: "client",
      redirectUri: "https://app.test/auth/callback",
      store,
      transient,
      fetch: fetchImpl as unknown as typeof fetch,
      navigate: (url) => {
        authorizeUrl = url;
      },
    });
    await auth.signIn();
    const parsed = new URL(authorizeUrl);
    const nonce = parsed.searchParams.get("nonce")!;
    const state = parsed.searchParams.get("state")!;
    fetchState.tokens.idToken = await new SignJWT({ nonce })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(ISSUER)
      .setAudience("client")
      .setSubject("user-1")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);

    const session = await auth.handleCallback(`?code=abc&state=${state}`);
    expect(session).toMatchObject({ accountId: "user-1", accessToken: "access-1", refreshToken: "refresh-1" });
    expect(await store.load()).toMatchObject({ accountId: "user-1" });
    expect(transient.getItem("gumply:oidc-attempt")).toBeNull();
    vi.unstubAllGlobals();
  });

  it("rejects a state mismatch", async () => {
    const store = createMemoryTokenStore();
    const transient = new MemoryStorage();
    const auth = new BrowserAuth({ issuer: ISSUER, clientId: "client", redirectUri: "https://app.test/auth/callback", store, transient, navigate: () => undefined, fetch: (async () => new Response("{}")) as typeof fetch });
    transient.setItem("gumply:oidc-attempt", JSON.stringify({ state: "a", nonce: "n", verifier: "v", redirectUri: "https://app.test/auth/callback" }));
    await expect(auth.handleCallback("?code=x&state=b")).rejects.toMatchObject({ code: "state_mismatch" });
  });
});

describe("B8: refresh and storage", () => {
  it("rotates the refresh token and keeps the access token in the session", async () => {
    const expired: BrowserSession = {
      issuer: ISSUER,
      clientId: "client",
      accountId: "user-1",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: 0,
    };
    const store = createMemoryTokenStore(expired);
    const fetchImpl = await issuerFetch({ tokens: {} });
    const auth = new BrowserAuth({
      issuer: ISSUER,
      clientId: "client",
      redirectUri: "https://app.test/auth/callback",
      store,
      fetch: fetchImpl as unknown as typeof fetch,
      now: () => 1_000,
    });
    const refreshed = await auth.refresh();
    expect(refreshed).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2", expiresAt: 1_000 + 3_600_000 });
    expect(await store.load()).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
  });

  it("uses no localStorage", async () => {
    const localStorageSpy = vi.fn(() => {
      throw new Error("localStorage must not be used");
    });
    vi.stubGlobal("localStorage", { getItem: localStorageSpy, setItem: localStorageSpy, removeItem: localStorageSpy });
    const store = createMemoryTokenStore();
    await store.save({ issuer: ISSUER, clientId: "client", accountId: "u", accessToken: "a", expiresAt: Date.now() + 60_000 });
    expect(localStorageSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
