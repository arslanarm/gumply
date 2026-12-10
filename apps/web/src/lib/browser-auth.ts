/**
 * B8 step 1: browser OIDC Authorization Code + PKCE with a redirect transport.
 *
 * The desktop client (apps/desktop/src/sync-auth.ts) uses a loopback listener;
 * here the browser leaves the page for the issuer and comes back to
 * `/auth/callback`. The transient PKCE state lives in **sessionStorage**; the
 * session (refresh token included) lives in an IndexedDB store, or only in
 * memory in "shared computer" mode. Nothing is kept in localStorage.
 */
import { createRemoteJWKSet, jwtVerify } from "jose";

export class BrowserAuthError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "BrowserAuthError";
  }
}

export interface BrowserSession {
  issuer: string;
  clientId: string;
  accountId: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** Unix ms after which the access token should be refreshed. */
  expiresAt: number;
}

export interface BrowserTokenStore {
  load(): Promise<BrowserSession | null>;
  save(session: BrowserSession): Promise<void>;
  clear(): Promise<void>;
}

export interface Discovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

export type FetchLike = typeof fetch;

export interface BrowserAuthOptions {
  issuer: string;
  clientId: string;
  /** The page's own callback, e.g. `${origin}/auth/callback`. */
  redirectUri: string;
  scopes?: readonly string[];
  resource?: string;
  store: BrowserTokenStore;
  fetch?: FetchLike;
  now?: () => number;
  /** PKCE/state/nonce for the round trip; defaults to sessionStorage. */
  transient?: Storage;
  /** Defaults to assigning `location.href` (tests pass a spy). */
  navigate?: (url: string) => void;
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

const encoder = new TextEncoder();
const TRANSIENT_KEY = "gumply:oidc-attempt";

export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** RFC 7636 S256: BASE64URL(SHA-256(ASCII(verifier))). */
export async function codeChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export async function createPkce(): Promise<Pkce> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64Url(bytes);
  return { verifier, challenge: await codeChallengeS256(verifier) };
}

export function randomSecret(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(16)));
}

export interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  nonce: string;
  codeChallenge: string;
  resource?: string;
}

export function buildAuthorizeUrl(authorizationEndpoint: string, params: AuthorizeParams): string {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes.join(" "));
  if (params.scopes.includes("offline_access")) url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (params.resource) url.searchParams.set("resource", params.resource);
  return url.toString();
}

async function postForm(fetchImpl: FetchLike, url: string, form: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: response.status, body };
}

function readTokens(body: Record<string, unknown>, requireIdToken: boolean): { accessToken: string; refreshToken?: string; idToken?: string; expiresIn: number } {
  if (typeof body.access_token !== "string" || body.access_token.length === 0) throw new BrowserAuthError("token_exchange_failed");
  if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") throw new BrowserAuthError("token_exchange_failed");
  const idToken = typeof body.id_token === "string" && body.id_token.length > 0 ? body.id_token : undefined;
  if (requireIdToken && !idToken) throw new BrowserAuthError("token_exchange_failed");
  const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? Math.max(0, body.expires_in) : 3600;
  return {
    accessToken: body.access_token,
    expiresIn,
    ...(idToken ? { idToken } : {}),
    ...(typeof body.refresh_token === "string" && body.refresh_token.length > 0 ? { refreshToken: body.refresh_token } : {}),
  };
}

interface Attempt {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
}

export class BrowserAuth {
  private discoveryCache: Discovery | null = null;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly scopes: readonly string[];
  private readonly transient: Storage | null;
  private readonly navigate: (url: string) => void;

  constructor(private readonly options: BrowserAuthOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.scopes = options.scopes ?? ["openid", "offline_access"];
    this.transient = options.transient ?? (typeof sessionStorage === "undefined" ? null : sessionStorage);
    this.navigate = options.navigate ?? ((url) => window.location.assign(url));
  }

  async discover(): Promise<Discovery> {
    if (this.discoveryCache) return this.discoveryCache;
    const url = `${this.options.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
    const response = await this.fetchImpl(url, { headers: { accept: "application/json" } });
    if (!response.ok) throw new BrowserAuthError("discovery_failed");
    const body = (await response.json()) as Record<string, unknown>;
    const required = (key: string): string => {
      const value = body[key];
      if (typeof value !== "string" || value.length === 0) throw new BrowserAuthError("discovery_failed");
      return value;
    };
    this.discoveryCache = {
      issuer: required("issuer"),
      authorizationEndpoint: required("authorization_endpoint"),
      tokenEndpoint: required("token_endpoint"),
      jwksUri: required("jwks_uri"),
    };
    return this.discoveryCache;
  }

  /** Start the redirect flow; the page leaves for the issuer. */
  async signIn(): Promise<void> {
    const discovery = await this.discover();
    const pkce = await createPkce();
    const attempt: Attempt = {
      state: randomSecret(),
      nonce: randomSecret(),
      verifier: pkce.verifier,
      redirectUri: this.options.redirectUri,
    };
    this.transient?.setItem(TRANSIENT_KEY, JSON.stringify(attempt));
    this.navigate(
      buildAuthorizeUrl(discovery.authorizationEndpoint, {
        clientId: this.options.clientId,
        redirectUri: attempt.redirectUri,
        scopes: this.scopes,
        state: attempt.state,
        nonce: attempt.nonce,
        codeChallenge: pkce.challenge,
        ...(this.options.resource ? { resource: this.options.resource } : {}),
      }),
    );
  }

  private takeAttempt(): Attempt {
    const raw = this.transient?.getItem(TRANSIENT_KEY);
    this.transient?.removeItem(TRANSIENT_KEY);
    if (!raw) throw new BrowserAuthError("no_attempt");
    try {
      return JSON.parse(raw) as Attempt;
    } catch {
      throw new BrowserAuthError("no_attempt");
    }
  }

  /** Finish the redirect: exchange the code and verify the id_token. */
  async handleCallback(search: string): Promise<BrowserSession> {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    if (params.get("error")) throw new BrowserAuthError(params.get("error") ?? "sign_in_failed");
    const attempt = this.takeAttempt();
    if ((params.get("state") ?? "") !== attempt.state) throw new BrowserAuthError("state_mismatch");
    const code = params.get("code");
    if (!code) throw new BrowserAuthError("no_code");
    const discovery = await this.discover();
    const { status, body } = await postForm(this.fetchImpl, discovery.tokenEndpoint, {
      grant_type: "authorization_code",
      code,
      redirect_uri: attempt.redirectUri,
      client_id: this.options.clientId,
      code_verifier: attempt.verifier,
    });
    if (status !== 200) throw new BrowserAuthError("token_exchange_failed");
    const tokens = readTokens(body, true);
    const { subject } = await this.verifyIdToken(tokens.idToken!, discovery, attempt.nonce);
    const session: BrowserSession = {
      issuer: this.options.issuer,
      clientId: this.options.clientId,
      accountId: subject,
      accessToken: tokens.accessToken,
      expiresAt: this.now() + tokens.expiresIn * 1000,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
    };
    await this.options.store.save(session);
    return session;
  }

  private async verifyIdToken(idToken: string, discovery: Discovery, nonce: string): Promise<{ subject: string }> {
    try {
      const { payload } = await jwtVerify(idToken, createRemoteJWKSet(new URL(discovery.jwksUri)), {
        issuer: discovery.issuer,
        audience: this.options.clientId,
        algorithms: ["RS256", "PS256", "ES256", "EdDSA"],
        requiredClaims: ["sub", "iss", "aud", "exp"],
        clockTolerance: 5,
      });
      if (typeof payload.sub !== "string" || payload.sub.length === 0) throw new BrowserAuthError("no_subject");
      if (payload.nonce !== nonce) throw new BrowserAuthError("nonce_mismatch");
      return { subject: payload.sub };
    } catch (error) {
      if (error instanceof BrowserAuthError) throw error;
      throw new BrowserAuthError("id_token_invalid");
    }
  }

  /** The stored session, refreshed if the access token is (nearly) expired. */
  async current(): Promise<BrowserSession | null> {
    const session = await this.options.store.load();
    if (!session) return null;
    if (session.expiresAt - this.now() > 30_000) return session;
    if (!session.refreshToken) return session; // cannot refresh; caller decides
    return this.refresh(session);
  }

  async refresh(session?: BrowserSession): Promise<BrowserSession> {
    const current = session ?? (await this.options.store.load());
    if (!current?.refreshToken) throw new BrowserAuthError("needs_signin");
    const discovery = await this.discover();
    const { status, body } = await postForm(this.fetchImpl, discovery.tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: current.refreshToken,
      client_id: this.options.clientId,
    });
    if (status !== 200) {
      await this.options.store.clear();
      throw new BrowserAuthError("refresh_failed");
    }
    const tokens = readTokens(body, false);
    const next: BrowserSession = {
      ...current,
      accessToken: tokens.accessToken,
      expiresAt: this.now() + tokens.expiresIn * 1000,
      // Rotation: use the new refresh token when the issuer returns one.
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
    };
    await this.options.store.save(next);
    return next;
  }

  async signOut(): Promise<void> {
    this.transient?.removeItem(TRANSIENT_KEY);
    await this.options.store.clear();
  }
}
