/**
 * A tiny OIDC issuer for the browser sign-in e2e (B8-5): discovery, authorize
 * (immediate redirect), token (PKCE S256 checked) and a JWKS. Node only; the
 * test proxies it at the web origin's `/__auth` so `connect-src 'self'` holds.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { SignJWT, exportJWK, generateKeyPair, type KeyLike } from "jose";

export interface TestIssuer {
  issuer: string;
  close(): Promise<void>;
}

interface Code {
  challenge: string;
  redirectUri: string;
  nonce: string;
  clientId: string;
  subject: string;
}

const base64Url = (value: Buffer) => value.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function body(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

export async function startTestIssuer(options: { port: number; path: string; clientId: string; publicIssuer?: string; subject?: string }): Promise<TestIssuer> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const codes = new Map<string, Code>();
  let issuer = "";

  const send = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(value));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer || "http://placeholder");
    const publicIssuer = options.publicIssuer ?? `${url.protocol}//${req.headers.host}${options.path}`;
    issuer = publicIssuer;
    try {
      if (url.pathname === `${options.path}/.well-known/openid-configuration`) {
        send(res, 200, {
          issuer: publicIssuer,
          authorization_endpoint: `${publicIssuer}/authorize`,
          token_endpoint: `${publicIssuer}/token`,
          jwks_uri: `${publicIssuer}/jwks`,
        });
        return;
      }
      if (url.pathname === `${options.path}/jwks`) {
        send(res, 200, { keys: [jwk] });
        return;
      }
      if (url.pathname === `${options.path}/authorize`) {
        const redirect = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const nonce = url.searchParams.get("nonce") ?? "";
        const clientId = url.searchParams.get("client_id") ?? "";
        const challenge = url.searchParams.get("code_challenge") ?? "";
        if (!redirect || !challenge || clientId !== options.clientId) {
          send(res, 400, { error: "invalid_request" });
          return;
        }
        if (url.searchParams.get("code_challenge_method") !== "S256") {
          send(res, 400, { error: "invalid_request" });
          return;
        }
        const code = base64Url(randomBytes(24));
        const subject = url.searchParams.get("subject") ?? options.subject ?? "browser-test-user";
        codes.set(code, { challenge, redirectUri: redirect, nonce, clientId, subject });
        const target = new URL(redirect);
        target.searchParams.set("code", code);
        target.searchParams.set("state", state);
        res.writeHead(302, { location: target.toString() });
        res.end();
        return;
      }
      if (url.pathname === `${options.path}/token` && req.method === "POST") {
        const form = await body(req);
        const grant = form.get("grant_type");
        if (grant === "authorization_code") {
          const code = form.get("code") ?? "";
          const entry = codes.get(code);
          if (!entry || form.get("client_id") !== entry.clientId) {
            send(res, 400, { error: "invalid_grant" });
            return;
          }
          const verifier = form.get("code_verifier") ?? "";
          const challenge = base64Url(createHash("sha256").update(verifier).digest());
          if (challenge !== entry.challenge) {
            send(res, 400, { error: "invalid_grant" });
            return;
          }
          codes.delete(code);
          const idToken = await new SignJWT({ nonce: entry.nonce })
            .setProtectedHeader({ alg: "RS256" })
            .setIssuer(publicIssuer)
            .setAudience(entry.clientId)
            .setSubject(entry.subject)
            .setIssuedAt()
            .setExpirationTime("1h")
            .sign(privateKey as KeyLike);
          send(res, 200, { access_token: `access-${entry.subject}-${Date.now()}`, token_type: "Bearer", expires_in: 3600, refresh_token: `refresh:${entry.subject}:1`, id_token: idToken });
          return;
        }
        if (grant === "refresh_token") {
          const previous = form.get("refresh_token") ?? "";
          const subject = /^refresh:([^:]+):/.exec(previous)?.[1] ?? options.subject ?? "browser-test-user";
          send(res, 200, { access_token: `access-${subject}-${Date.now()}`, token_type: "Bearer", expires_in: 3600, refresh_token: `refresh:${subject}:${Date.now()}` });
          return;
        }
        send(res, 400, { error: "unsupported_grant_type" });
        return;
      }
      send(res, 404, { error: "not_found" });
    } catch (error) {
      send(res, 500, { error: "issuer_failed", detail: String(error) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolve());
  });

  return {
    get issuer() {
      return issuer;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
