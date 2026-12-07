/**
 * Desktop sign-in for Gumply Sync (plan/sync §5, C2).
 *
 * OIDC Authorization Code with PKCE (S256), `state` and `nonce`, opened in the
 * system browser, redirected to a one-shot loopback listener (RFC 8252). Tokens
 * live only in the main process, in a TokenStore (the app uses `safeStorage`);
 * nothing here returns a token. This module is plain Node — no Electron import —
 * so PKCE, state/nonce and the listener are unit-tested.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createRemoteJWKSet, jwtVerify } from "jose";

/** An auth failure with a short code; never carries a URL, token or issuer detail. */
export class SyncAuthError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SyncAuthError";
  }
}

/** What is persisted after a successful sign-in. Tokens never leave the main process. */
export interface StoredSession {
  issuer: string;
  clientId: string;
  accountId: string;
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** Unix ms after which the access token should be refreshed. */
  expiresAt: number;
}

export interface TokenStore {
  load(): Promise<StoredSession | null>;
  save(session: StoredSession): Promise<void>;
  clear(): Promise<void>;
}

/** The only sign-in state any UI may see. */
export interface SyncStatus {
  signedIn: boolean;
  accountId?: string;
}

export type FetchLike = typeof fetch;

export interface SyncAuthOptions {
  /** The identity server's issuer URL, e.g. `https://auth.example`. */
  issuer: string;
  /** The public client registered for the desktop app. */
  clientId: string;
  /** Defaults to `openid offline_access` so a refresh token is issued. */
  scopes?: string[];
  /** Opens a URL in the system browser. */
  openExternal(url: string): void | Promise<void>;
  store: TokenStore;
  fetch?: FetchLike;
  now?: () => number;
  /** The loopback wait; five minutes (RFC 8252) unless a test lowers it. */
  callbackTimeoutMs?: number;
  /** Receives short event codes only. */
  log?: (code: string) => void;
}

export interface Discovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  revocationEndpoint?: string;
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

export function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** RFC 7636 S256: `BASE64URL(SHA256(ASCII(verifier)))`. */
export function codeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function createPkce(): Pkce {
  const verifier = base64Url(randomBytes(32));
  return { verifier, challenge: codeChallengeS256(verifier) };
}

/** Constant-time comparison for a state value or a nonce. */
export function sameSecret(expected: string | undefined, actual: string | undefined): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function assertCallbackState(expected: string, actual: string | undefined): void {
  if (!sameSecret(expected, actual)) throw new SyncAuthError("state_mismatch");
}

export function assertIdTokenNonce(expected: string, actual: string | undefined): void {
  if (!sameSecret(expected, actual)) throw new SyncAuthError("nonce_mismatch");
}

export interface AuthorizeUrlParams {
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  nonce: string;
  codeChallenge: string;
}

/** Build the authorize URL; `authorization_endpoint` comes from discovery. */
export function buildAuthorizeUrl(authorizationEndpoint: string, params: AuthorizeUrlParams): string {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("scope", params.scopes.join(" "));
  // Refresh tokens are only issued for offline_access together with consent.
  if (params.scopes.includes("offline_access")) url.searchParams.set("prompt", "consent");
  url.searchParams.set("state", params.state);
  url.searchParams.set("nonce", params.nonce);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export interface CallbackParams {
  code?: string;
  state?: string;
  error?: string;
}

export interface Loopback {
  redirectUri: string;
  waitForCallback(): Promise<CallbackParams>;
  close(): Promise<void>;
}

/**
 * One-shot HTTP listener on a random 127.0.0.1 port (RFC 8252). It answers the
 * first `/callback` request with a tiny close-your-browser page, then closes.
 */
export async function startLoopback(callbackPath = "/callback"): Promise<Loopback> {
  let settle!: (value: CallbackParams) => void;
  let fail!: (error: unknown) => void;
  const received = new Promise<CallbackParams>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });

  const server: Server = createServer((request, response) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      response.statusCode = 400;
      response.end();
      return;
    }
    if (request.method !== "GET" || url.pathname !== callbackPath) {
      response.statusCode = 404;
      response.end();
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "connection": "close",
    });
    response.end("<!doctype html><meta charset=utf-8><title>Gumply</title><p>You can close this window and return to Gumply.</p>");
    settle({
      code: url.searchParams.get("code") ?? undefined,
      state: url.searchParams.get("state") ?? undefined,
      error: url.searchParams.get("error") ?? undefined,
    });
  });
  server.on("error", fail);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(0, "127.0.0.1");
  });
  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === "string") {
    server.close();
    throw new SyncAuthError("loopback_failed");
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    redirectUri: `http://127.0.0.1:${address.port}${callbackPath}`,
    waitForCallback: () => received,
    close,
  };
}

function requireUrl(value: unknown): string {
  if (typeof value !== "string") throw new SyncAuthError("bad_discovery");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SyncAuthError("bad_discovery");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SyncAuthError("bad_discovery");
  return value;
}

function withoutTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

export async function discover(issuer: string, doFetch: FetchLike): Promise<Discovery> {
  const response = await doFetch(`${withoutTrailingSlash(issuer)}/.well-known/openid-configuration`, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new SyncAuthError("discovery_failed");
  const body = (await response.json()) as Record<string, unknown>;
  if (typeof body.issuer !== "string" || withoutTrailingSlash(body.issuer) !== withoutTrailingSlash(issuer)) {
    throw new SyncAuthError("issuer_mismatch");
  }
  const discovery: Discovery = {
    issuer: body.issuer,
    authorizationEndpoint: requireUrl(body.authorization_endpoint),
    tokenEndpoint: requireUrl(body.token_endpoint),
    jwksUri: requireUrl(body.jwks_uri),
  };
  if (body.revocation_endpoint !== undefined) discovery.revocationEndpoint = requireUrl(body.revocation_endpoint);
  return discovery;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  id_token?: unknown;
  token_type?: unknown;
  expires_in?: unknown;
}

async function postForm(doFetch: FetchLike, url: string, form: Record<string, string>): Promise<{ status: number; body: TokenResponse }> {
  const response = await doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  let body: TokenResponse = {};
  try {
    body = (await response.json()) as TokenResponse;
  } catch {
    body = {};
  }
  return { status: response.status, body };
}

function readTokens(body: TokenResponse): { accessToken: string; refreshToken?: string; idToken: string; expiresIn: number } {
  if (typeof body.access_token !== "string" || body.access_token.length === 0) throw new SyncAuthError("token_exchange_failed");
  if (typeof body.id_token !== "string" || body.id_token.length === 0) throw new SyncAuthError("token_exchange_failed");
  if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") {
    throw new SyncAuthError("token_exchange_failed");
  }
  const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? Math.max(0, body.expires_in) : 3600;
  return {
    accessToken: body.access_token,
    idToken: body.id_token,
    expiresIn,
    ...(typeof body.refresh_token === "string" && body.refresh_token.length > 0 ? { refreshToken: body.refresh_token } : {}),
  };
}

async function verifyIdToken(
  idToken: string,
  discovery: Discovery,
  clientId: string,
  nonce: string | null,
): Promise<{ subject: string; nonce?: string }> {
  const jwks = createRemoteJWKSet(new URL(discovery.jwksUri));
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: discovery.issuer,
    audience: clientId,
    algorithms: ["RS256", "PS256", "ES256", "EdDSA"],
    requiredClaims: ["sub", "iss", "aud", "exp"],
    clockTolerance: 5,
  });
  if (typeof payload.sub !== "string" || payload.sub.length === 0) throw new SyncAuthError("no_subject");
  const actualNonce = typeof payload.nonce === "string" ? payload.nonce : undefined;
  if (nonce !== null) assertIdTokenNonce(nonce, actualNonce);
  return { subject: payload.sub, ...(actualNonce ? { nonce: actualNonce } : {}) };
}

/** The desktop sign-in state machine. One instance per app process. */
export class SyncAuth {
  private readonly issuer: string;
  private readonly clientId: string;
  private readonly scopes: string[];
  private readonly openExternal: (url: string) => void | Promise<void>;
  private readonly store: TokenStore;
  private readonly doFetch: FetchLike;
  private readonly now: () => number;
  private readonly callbackTimeoutMs: number;
  private readonly log: (code: string) => void;
  private discovery: Discovery | null = null;

  constructor(options: SyncAuthOptions) {
    if (!options.issuer || !options.clientId) throw new Error("issuer and clientId are required");
    this.issuer = options.issuer;
    this.clientId = options.clientId;
    this.scopes = options.scopes ?? ["openid", "offline_access"];
    this.openExternal = options.openExternal;
    this.store = options.store;
    this.doFetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.callbackTimeoutMs = options.callbackTimeoutMs ?? 5 * 60 * 1000;
    this.log = options.log ?? (() => undefined);
  }

  private async endpoints(): Promise<Discovery> {
    this.discovery ??= await discover(this.issuer, this.doFetch);
    return this.discovery;
  }

  /** Run the full Authorization Code + PKCE flow, persist the session, return the status. */
  async signIn(): Promise<SyncStatus> {
    try {
      const discovery = await this.endpoints();
      const pkce = createPkce();
      const state = base64Url(randomBytes(32));
      const nonce = base64Url(randomBytes(32));
      const loopback = await startLoopback();
      try {
        const authorizeUrl = buildAuthorizeUrl(discovery.authorizationEndpoint, {
          clientId: this.clientId,
          redirectUri: loopback.redirectUri,
          scopes: this.scopes,
          state,
          nonce,
          codeChallenge: pkce.challenge,
        });
        await this.openExternal(authorizeUrl);

        const callback = await withTimeout(loopback.waitForCallback(), this.callbackTimeoutMs);
        if (callback.error) throw new SyncAuthError("authorization_denied");
        if (!callback.code) throw new SyncAuthError("authorization_failed");
        assertCallbackState(state, callback.state);

        const { status, body } = await postForm(this.doFetch, discovery.tokenEndpoint, {
          grant_type: "authorization_code",
          code: callback.code,
          redirect_uri: loopback.redirectUri,
          client_id: this.clientId,
          code_verifier: pkce.verifier,
        });
        if (status !== 200) throw new SyncAuthError("token_exchange_failed");
        const tokens = readTokens(body);
        const { subject } = await verifyIdToken(tokens.idToken, discovery, this.clientId, nonce);

        const session: StoredSession = {
          issuer: this.issuer,
          clientId: this.clientId,
          accountId: subject,
          accessToken: tokens.accessToken,
          idToken: tokens.idToken,
          expiresAt: this.now() + tokens.expiresIn * 1000,
          ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        };
        try {
          await this.store.save(session);
        } catch {
          throw new SyncAuthError("storage_unavailable");
        }
        this.log("signed_in");
        return { signedIn: true, accountId: subject };
      } finally {
        await loopback.close();
      }
    } catch (error) {
      const code = error instanceof SyncAuthError ? error.code : "sign_in_failed";
      this.log(`sign_in_failed:${code}`);
      throw error instanceof SyncAuthError ? error : new SyncAuthError(code);
    }
  }

  /** Sign-in state for the UI: never a token. Refreshes an expired access token. */
  async status(): Promise<SyncStatus> {
    const session = await this.currentSession();
    return session ? { signedIn: true, accountId: session.accountId } : { signedIn: false };
  }

  /** A usable access token for API calls, refreshed if needed; main process only. */
  async getAccessToken(): Promise<string | null> {
    return (await this.currentSession())?.accessToken ?? null;
  }

  /** Revoke what the issuer allows, then forget the session. */
  async signOut(): Promise<void> {
    const session = await this.store.load().catch(() => null);
    if (session) {
      try {
        const discovery = await this.endpoints();
        if (discovery.revocationEndpoint) {
          const token = session.refreshToken ?? session.accessToken;
          await postForm(this.doFetch, discovery.revocationEndpoint, {
            token,
            token_type_hint: session.refreshToken ? "refresh_token" : "access_token",
            client_id: this.clientId,
          });
        }
      } catch {
        // Best-effort: signing out locally always succeeds.
      }
    }
    await this.store.clear();
    this.log("signed_out");
  }

  private async currentSession(): Promise<StoredSession | null> {
    const session = await this.store.load();
    if (!session) return null;
    if (session.issuer !== this.issuer || session.clientId !== this.clientId) {
      await this.store.clear();
      return null;
    }
    if (session.expiresAt > this.now() + 30_000) return session;
    if (!session.refreshToken) {
      await this.store.clear();
      return null;
    }
    try {
      return await this.refresh(session);
    } catch {
      await this.store.clear();
      this.log("session_expired");
      return null;
    }
  }

  private async refresh(session: StoredSession): Promise<StoredSession> {
    const discovery = await this.endpoints();
    const { status, body } = await postForm(this.doFetch, discovery.tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: session.refreshToken!,
      client_id: this.clientId,
    });
    if (status !== 200) throw new SyncAuthError("refresh_failed");
    const tokens = readTokens(body);
    let accountId = session.accountId;
    if (tokens.idToken) {
      const verified = await verifyIdToken(tokens.idToken, discovery, this.clientId, null);
      accountId = verified.subject;
    }
    const next: StoredSession = {
      ...session,
      accountId,
      accessToken: tokens.accessToken,
      idToken: tokens.idToken,
      expiresAt: this.now() + tokens.expiresIn * 1000,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    };
    await this.store.save(next);
    return next;
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SyncAuthError("callback_timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
