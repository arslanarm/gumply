/**
 * The sync HTTP/WS contract, run against any server that implements it.
 *
 * Parameterised by a launcher so the same suite runs against the open test
 * server (here) and once against the real `apps/sync-api` before it moves to
 * the private repo. After the split the private repo imports this same suite.
 *
 * Everything is driven over HTTP/WS with a real device challenge/session, so
 * the suite is server-agnostic: no SQL, no server imports.
 *
 * Known gaps (not reachable over HTTP alone):
 * - `410 pruned{oldest}` needs the server's GC/time prune; covered by the
 *   client's long-absence path in `apps/desktop/test/sync/rules.test.ts`.
 * - Link rate rules (`429 link_rate_limited` for 3 open / 5 per hour, and
 *   `429 link_locked` after 3 mismatches in 24 h) are covered directly against
 *   the open server in `apps/desktop/test/sync/link-rate.test.ts`.
 */
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeContainer } from "@gumply/sync-crypto";

export interface ContractEnv {
  baseUrl: string;
  /** The account id the valid token resolves to (`/api/me` must return it). */
  accountId: string;
  /** A valid, allowlisted bearer. */
  token: string;
  tokenThatFailsVerification: string;
  tokenForUnknownAccount: string;
  tokenForDisallowedAccount: string;
  close(): Promise<void>;
}

const b64 = (bytes: Uint8Array | Buffer) => Buffer.from(bytes).toString("base64");

/** A frame whose header says `epoch` (the server only checks the opaque header). */
function frameFor(epoch: number): Buffer {
  const frame = Buffer.alloc(40);
  frame[0] = 1; // FRAME_MAGIC
  frame.writeUInt32BE(epoch, 1);
  return frame;
}

/** A container parseable by `parseContainer(_, epoch)`. */
function containerFor(epoch: number): Buffer {
  return Buffer.from(encodeContainer([new Uint8Array(frameFor(epoch))]));
}

function deviceSessionMessage(challenge: string, accountId: string, deviceId: string): Uint8Array {
  return new TextEncoder().encode(`gumply-device-session/v1\n${challenge}\n${accountId}\n${deviceId}`);
}

interface Reply {
  status: number;
  body: Record<string, unknown> | null;
  headers: Headers;
}

async function call(
  baseUrl: string,
  path: string,
  options: {
    method?: string;
    token?: string | null;
    session?: string;
    json?: unknown;
    raw?: Buffer;
    headers?: Record<string, string>;
  } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? ""}`;
  if (options.session) headers["x-gumply-device-session"] = options.session;
  let body: BodyInit | undefined;
  if (options.raw) {
    body = options.raw as unknown as BodyInit;
  } else if (options.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.json);
  }
  const response = await fetch(`${baseUrl}${path}`, { method: options.method ?? "GET", headers, body });
  const text = await response.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

/** Register a device over HTTP, prove the Ed25519 auth key, and open a session. */
async function openDevice(
  env: ContractEnv,
  name: string,
): Promise<{ deviceId: string; session: string }> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const authPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const registered = await call(env.baseUrl, "/api/devices", {
    method: "POST",
    token: env.token,
    json: { name, publicKey: b64(new Uint8Array(32).fill(7)), authPublicKey: b64(authPublicKey) },
  });
  expect(registered.status).toBe(201);
  const deviceId = registered.body!.id as string;
  const challenged = await call(env.baseUrl, `/api/devices/${deviceId}/challenge`, { method: "POST", token: env.token });
  expect(challenged.status).toBe(200);
  const challenge = challenged.body!.challenge as string;
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, deviceSessionMessage(challenge, env.accountId, deviceId)),
  );
  const opened = await call(env.baseUrl, `/api/devices/${deviceId}/session`, {
    method: "POST",
    token: env.token,
    json: { challenge, signature: b64(signature) },
  });
  expect(opened.status).toBe(200);
  return { deviceId, session: opened.body!.token as string };
}

/**
 * Send a raw WebSocket upgrade and read the HTTP status line straight off the
 * TCP socket. Using `net` (not `http.request`) avoids the client's own
 * upgrade/response race and is deterministic for both 101 and error statuses.
 */
function probeUpgrade(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const target = new URL(url.replace(/^http/, "ws"));
    const lines = [
      `GET ${target.pathname} HTTP/1.1`,
      `host: ${target.hostname}:${target.port}`,
      "connection: Upgrade",
      "upgrade: websocket",
      `sec-websocket-key: ${b64(randomBytes(16))}`,
      "sec-websocket-version: 13",
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      "",
      "",
    ];
    const socket = connect(Number(target.port), target.hostname, () => socket.write(lines.join("\r\n")));
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("upgrade probe timed out"));
    }, 3000);
    timer.unref?.();
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("latin1");
      const match = buffer.match(/^HTTP\/1\.1 (\d{3})/);
      if (match) {
        clearTimeout(timer);
        socket.destroy();
        resolve(Number(match[1]));
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function freshVault(env: ContractEnv, name: string): Promise<{ deviceId: string; session: string; vaultId: string }> {
  const device = await openDevice(env, name);
  const vault = await call(env.baseUrl, "/api/vaults", { method: "POST", token: env.token, session: device.session });
  expect(vault.status).toBe(201);
  return { ...device, vaultId: vault.body!.id as string };
}

export function runSyncContract(label: string, start: () => Promise<ContractEnv>): void {
  describe(`${label}: sync API contract`, () => {
    let env: ContractEnv;
    beforeAll(async () => {
      env = await start();
    });
    afterAll(async () => {
      await env?.close();
    });

    describe("account auth", () => {
      it("accepts a valid token and reports the account", async () => {
        const me = await call(env.baseUrl, "/api/me", { token: env.token });
        expect(me.status).toBe(200);
        expect(me.body).toEqual({ accountId: env.accountId });
      });

      it("rejects a token that fails verification with 401", async () => {
        const me = await call(env.baseUrl, "/api/me", { token: env.tokenThatFailsVerification });
        expect(me.status).toBe(401);
        expect(me.body?.error).toBe("unauthorized");
      });

      it("rejects a verified token with no account as 403 unknown_account", async () => {
        const me = await call(env.baseUrl, "/api/me", { token: env.tokenForUnknownAccount });
        expect(me.status).toBe(403);
        expect(me.body?.error).toBe("unknown_account");
      });

      it("rejects a non-allowlisted account as 403 sync_not_allowed", async () => {
        const me = await call(env.baseUrl, "/api/me", { token: env.tokenForDisallowedAccount });
        expect(me.status).toBe(403);
        expect(me.body?.error).toBe("sync_not_allowed");
      });

      it("rejects a missing bearer as 401", async () => {
        const me = await call(env.baseUrl, "/api/me", { token: null });
        expect(me.status).toBe(401);
      });
    });

    describe("commit log", () => {
      it("enforces seq/epoch/blob/client-id rules", async () => {
        const { session, vaultId } = await freshVault(env, "commit-device");
        const post = (body: Record<string, unknown>) =>
          call(env.baseUrl, `/api/vaults/${vaultId}/commits`, { method: "POST", token: env.token, session, json: body });

        const first = await post({ seq: 1, epoch: 1, clientCommitId: "c1", addsBlobs: [], frame: b64(frameFor(1)) });
        expect(first.status).toBe(201);
        expect(first.body).toEqual({ seq: 1 });

        const stale = await post({ seq: 1, epoch: 1, clientCommitId: "c2", addsBlobs: [], frame: b64(frameFor(1)) });
        expect(stale.status).toBe(409);
        expect(stale.body?.error).toBe("stale");
        expect(stale.body?.head).toBe(1);

        const staleEpoch = await post({ seq: 2, epoch: 2, clientCommitId: "c3", addsBlobs: [], frame: b64(frameFor(2)) });
        expect(staleEpoch.status).toBe(409);
        expect(staleEpoch.body?.error).toBe("stale_epoch");

        const missing = await post({ seq: 2, epoch: 1, clientCommitId: "c4", addsBlobs: [`b${"a".repeat(43)}`], frame: b64(frameFor(1)) });
        expect(missing.status).toBe(409);
        expect(missing.body?.error).toBe("missing_blob");

        // Same client id, same epoch header, different frame bytes → id reuse is refused.
        const reusedFrame = frameFor(1);
        reusedFrame[39] = 9;
        const reused = await post({ seq: 2, epoch: 1, clientCommitId: "c1", addsBlobs: [], frame: b64(reusedFrame) });
        expect(reused.status).toBe(409);
        expect(reused.body?.error).toBe("client_commit_id_reused");
      });
    });

    describe("snapshots", () => {
      it("stores one snapshot per seq and refuses a conflicting one", async () => {
        const { session, vaultId } = await freshVault(env, "snapshot-device");
        await call(env.baseUrl, `/api/vaults/${vaultId}/commits`, {
          method: "POST",
          token: env.token,
          session,
          json: { seq: 1, epoch: 1, clientCommitId: "s1", addsBlobs: [], frame: b64(frameFor(1)) },
        });
        const put = (seq: number, container: Buffer) =>
          call(env.baseUrl, `/api/vaults/${vaultId}/snapshots/${seq}`, {
            method: "PUT",
            token: env.token,
            session,
            json: { epoch: 1, liveBlobs: [], container: b64(container) },
          });
        const created = await put(1, containerFor(1));
        expect(created.status).toBe(201);
        const other = containerFor(1);
        other[other.length - 1] = 3;
        const exists = await put(1, other);
        expect(exists.status).toBe(409);
        expect(exists.body?.error).toBe("snapshot_exists");
        const beyond = await put(5, containerFor(1));
        expect(beyond.status).toBe(409);
        expect(beyond.body?.error).toBe("stale");
      });
    });

    describe("blobs", () => {
      it("stores a container, refuses a different payload under the same id", async () => {
        const { session, vaultId } = await freshVault(env, "blob-device");
        const blobId = `b${"x".repeat(43)}`;
        const put = (container: Buffer) =>
          call(env.baseUrl, `/api/vaults/${vaultId}/blobs/${blobId}`, {
            method: "PUT",
            token: env.token,
            session,
            headers: { "content-type": "application/octet-stream", "x-gumply-epoch": "1" },
            raw: container,
          });
        expect((await put(containerFor(1))).status).toBe(201);
        const different = containerFor(1);
        different[different.length - 1] = 5;
        const clash = await put(different);
        expect(clash.status).toBe(409);
        expect(clash.body?.error).toBe("blob_exists");
      });

      it("rejects a bad container and a bad epoch header", async () => {
        const { session, vaultId } = await freshVault(env, "blob-bad-device");
        const bad = await call(env.baseUrl, `/api/vaults/${vaultId}/blobs/b${"y".repeat(43)}`, {
          method: "PUT",
          token: env.token,
          session,
          headers: { "content-type": "application/octet-stream", "x-gumply-epoch": "1" },
          raw: Buffer.from("not a container"),
        });
        expect(bad.status).toBe(400);
        expect(bad.body?.error).toBe("bad_container");
        const badEpoch = await call(env.baseUrl, `/api/vaults/${vaultId}/blobs/b${"z".repeat(43)}`, {
          method: "PUT",
          token: env.token,
          session,
          headers: { "content-type": "application/octet-stream", "x-gumply-epoch": "0" },
          raw: containerFor(1),
        });
        expect(badEpoch.status).toBe(400);
        expect(badEpoch.body?.error).toBe("bad_epoch");
      });

      it("rejects a body over the 100 MB cap with 413", async () => {
        const { session, vaultId } = await freshVault(env, "blob-large-device");
        const status = await new Promise<number>((resolve, reject) => {
          const target = new URL(`${env.baseUrl}/api/vaults/${vaultId}/blobs/b${"w".repeat(43)}`);
          const probe = httpRequest(
            {
              host: target.hostname,
              port: target.port,
              path: target.pathname,
              method: "PUT",
              headers: {
                authorization: `Bearer ${env.token}`,
                "x-gumply-device-session": session,
                "content-type": "application/octet-stream",
                "x-gumply-epoch": "1",
                "content-length": String(100 * 1024 * 1024 + 1),
              },
            },
            (response) => {
              resolve(response.statusCode ?? 0);
              response.resume();
            },
          );
          probe.on("error", reject);
          probe.end();
        });
        expect(status).toBe(413);
      });
    });

    describe("device revocation", () => {
      it("drops the revoked device's session", async () => {
        const { deviceId, session } = await openDevice(env, "revoked-device");
        const before = await call(env.baseUrl, "/api/vaults", { method: "POST", token: env.token, session });
        expect(before.status).toBe(201);
        const revoked = await call(env.baseUrl, `/api/devices/${deviceId}`, { method: "DELETE", token: env.token, session });
        expect(revoked.status).toBe(200);
        const after = await call(env.baseUrl, "/api/vaults", { method: "POST", token: env.token, session });
        expect(after.status).toBe(403);
        expect(after.body?.error).toBe("device_session_required");
      });
    });

    describe("live relay upgrade", () => {
      const ws = () => `${env.baseUrl}/api/ws`;
      it("answers 401 without a token", async () => {
        expect(await probeUpgrade(ws(), {})).toBe(401);
      });
      it("answers 401 for a token that fails verification", async () => {
        expect(await probeUpgrade(ws(), { authorization: `Bearer ${env.tokenThatFailsVerification}` })).toBe(401);
      });
      it("answers 403 unknown_account", async () => {
        expect(await probeUpgrade(ws(), { authorization: `Bearer ${env.tokenForUnknownAccount}` })).toBe(403);
      });
      it("answers 403 sync_not_allowed", async () => {
        expect(await probeUpgrade(ws(), { authorization: `Bearer ${env.tokenForDisallowedAccount}` })).toBe(403);
      });
      it("answers 403 device_session_required without a device session", async () => {
        expect(await probeUpgrade(ws(), { authorization: `Bearer ${env.token}` })).toBe(403);
      });
      it("accepts a valid token and session", async () => {
        const { session } = await openDevice(env, "ws-device");
        expect(
          await probeUpgrade(ws(), { authorization: `Bearer ${env.token}`, "x-gumply-device-session": session }),
        ).toBe(101);
      });
    });
  });
}
