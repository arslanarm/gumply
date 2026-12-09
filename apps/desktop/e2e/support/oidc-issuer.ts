/**
 * A real in-process OIDC issuer (oidc-provider) for auth tests: port 0, a JSON Web
 * Key Set, two test accounts and an `admin` role claim.
 *
 * Tokens are signed with the issuer's own key, so tests exercise verification
 * against the provider's real JWKS without a browser interaction flow.
 */
import { createServer, type Server } from "node:http";
import { createRemoteJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT, type JWK } from "jose";
import Provider from "oidc-provider";

export interface TestIssuer {
  issuer: string;
  jwksUri: string;
  audience: string;
  /**
   * A signed token for one of the test accounts (audience defaults to the API
   * client). A negative `ttlSeconds` mints an already-expired token.
   */
  issueIdToken(accountId: string, audience?: string, ttlSeconds?: number): Promise<string>;
  close(): Promise<void>;
}

export interface JwtVerifierOptions {
  issuer: string;
  audience: string;
  jwksUri: string;
}

/**
 * The production-shaped token check the sync server does: verify the signature
 * against the issuer's JWKS, then the issuer and audience. Shared so client and
 * test-server auth tests exercise real JWTs, not a permissive stub.
 */
export function createJwtVerifier(options: JwtVerifierOptions): (token: string) => Promise<{ issuer: string; subject: string }> {
  const jwks = createRemoteJWKSet(new URL(options.jwksUri));
  return async (token: string) => {
    const { payload } = await jwtVerify(token, jwks, { issuer: options.issuer, audience: options.audience });
    return { issuer: payload.iss ?? "", subject: payload.sub ?? "" };
  };
}

const CLIENT_ID = "sync-api-test";
const CLIENT_SECRET = "test-secret";

/**
 * The desktop app's public client (C2): native, PKCE required, and a loopback
 * redirect whose port oidc-provider ignores for native clients (RFC 8252).
 */
export const DESKTOP_CLIENT_ID = "gumply-desktop";

const ACCOUNTS: Record<string, { admin: boolean }> = {
  "account-ada": { admin: false },
  "account-bob": { admin: false },
  "account-carol": { admin: false },
  "account-admin": { admin: true },
  // A validly-signed token whose subject the API maps to no account.
  "account-ghost": { admin: false },
};

export async function startTestIssuer(): Promise<TestIssuer> {
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  const kid = "sync-api-test-key";
  const privateJwk = { ...(await exportJWK(privateKey)), kid, alg: "RS256", use: "sig" } as JWK;

  // The issuer string includes the random port, so the port must be known first.
  let provider: Provider | null = null;
  const server: Server = createServer((req, res) => {
    if (!provider) {
      res.statusCode = 503;
      res.end();
      return;
    }
    provider.callback()(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    server.listen(0, "127.0.0.1");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no issuer port");
  const issuer = `http://127.0.0.1:${address.port}`;

  provider = new Provider(issuer, {
    jwks: { keys: [privateJwk] },
    // The desktop flow gets a signed JWT access token for the sync API (the
    // server verifies it against this issuer's JWKS).
    features: {
      resourceIndicators: {
        enabled: true,
        defaultResource: async () => "https://sync-api.test",
        getResourceServerInfo: async () => ({
          audience: DESKTOP_CLIENT_ID,
          scope: "openid offline_access",
          accessTokenFormat: "jwt",
          jwt: { sign: { alg: "RS256", key: privateKey, kid } },
        }),
      },
    },
    clients: [
      {
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uris: ["http://127.0.0.1:9/callback"],
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "client_secret_post",
      },
      {
        client_id: DESKTOP_CLIENT_ID,
        redirect_uris: ["http://127.0.0.1/callback"],
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
        application_type: "native",
      },
    ],
    claims: { openid: ["sub", "roles"] },
    findAccount: (_ctx, id) => {
      if (!ACCOUNTS[id]) throw new Error(`unknown test account ${id}`);
      return {
        accountId: id,
        async claims() {
          return { sub: id, roles: ACCOUNTS[id]!.admin ? ["admin"] : [] };
        },
      };
    },
  });
  const discovery = (await (await fetch(`${issuer}/.well-known/openid-configuration`)).json()) as {
    jwks_uri: string;
  };
  const issueIdToken = async (accountId: string, audience = CLIENT_ID, ttlSeconds = 300): Promise<string> => {
    const account = ACCOUNTS[accountId];
    if (!account) throw new Error(`unknown test account ${accountId}`);
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sub: accountId, roles: account.admin ? ["admin"] : [] })
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt(now + Math.min(0, ttlSeconds))
      .setExpirationTime(now + ttlSeconds)
      .sign(privateKey);
  };
  return {
    issuer,
    jwksUri: discovery.jwks_uri,
    audience: CLIENT_ID,
    issueIdToken,
    close: async () => {
      provider?.removeAllListeners();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
