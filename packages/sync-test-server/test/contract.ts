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
 * - `410 pruned{oldest}` needs the server's GC/time prune; exercised instead by
 *   the client's long-absence path in `apps/desktop/test/sync/rules.test.ts`.
 * - The 5-per-hour link-create limit depends on a wall clock; it is implemented
 *   in the open server but not asserted here (the contract has no injectable
 *   clock, and the real server's clock is SQL `now()`).
 */
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LIVE_KIND_AWARENESS,
  LIVE_KIND_SNAPSHOT,
  LIVE_KIND_Y_UPDATE,
  accountPublicKeyFromPrivateKey,
  computeEstablishmentProof,
  encryptLiveFrame,
  encodeContainer,
  importAccountPrivateKey,
} from "@gumply/sync-crypto";

/** A second (or third) account the sharing tests drive. */
export interface ContractAccount {
  accountId: string;
  email: string;
  /** A valid, allowlisted bearer for this account. */
  token: string;
  /** Raw X25519 account public key (base64), as the server holds it. */
  publicKey: string;
  /** PKCS#8 account private key (base64), so the contract can establish a device. */
  privateKey: string;
}

export interface ContractEnv {
  baseUrl: string;
  /** The account id the valid token resolves to (`/api/me` must return it). */
  accountId: string;
  /** A valid, allowlisted bearer. */
  token: string;
  tokenThatFailsVerification: string;
  tokenForUnknownAccount: string;
  tokenForDisallowedAccount: string;
  /** The primary account's key pair, for establishing an owner device. */
  accountKeys: { publicKey: string; privateKey: string };
  /** The primary account's email (shown as the inviter in invite views). */
  accountEmail: string;
  /** A second allowlisted account with a key and an email (invite/accept). */
  secondAccount: ContractAccount;
  /** An allowlisted account with an email but no account key (lookup → 404). */
  keylessAccount: { accountId: string; email: string; token: string };
  /** A not-allowlisted account's id and email (lookup and invite → 404). */
  disallowedAccountId: string;
  disallowedEmail: string;
  /** An email that belongs to no account (lookup → 404). */
  unknownEmail: string;
  /** Advance the servers' injected clock (the live 24 h idle test). */
  clock: { advance(ms: number): void };
  /** Test seam: ms until the socket scheduled for `deviceId` closes. */
  wsSocketDelayMs(deviceId: string): Promise<number | null>;
  /** Diagnostic: the vault's charged frame count for `epoch` (L-S1-4). */
  frameCounter(vaultId: string, epoch: number): Promise<number>;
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
async function openDeviceAs(
  baseUrl: string,
  token: string,
  accountId: string,
  name: string,
): Promise<{ deviceId: string; session: string }> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const authPublicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const registered = await call(baseUrl, "/api/devices", {
    method: "POST",
    token,
    json: { name, publicKey: b64(new Uint8Array(32).fill(7)), authPublicKey: b64(authPublicKey) },
  });
  expect(registered.status).toBe(201);
  const deviceId = registered.body!.id as string;
  const challenged = await call(baseUrl, `/api/devices/${deviceId}/challenge`, { method: "POST", token });
  expect(challenged.status).toBe(200);
  const challenge = challenged.body!.challenge as string;
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, deviceSessionMessage(challenge, accountId, deviceId)),
  );
  const opened = await call(baseUrl, `/api/devices/${deviceId}/session`, {
    method: "POST",
    token,
    json: { challenge, signature: b64(signature) },
  });
  expect(opened.status).toBe(200);
  return { deviceId, session: opened.body!.token as string };
}

async function openDevice(env: ContractEnv, name: string): Promise<{ deviceId: string; session: string }> {
  return openDeviceAs(env.baseUrl, env.token, env.accountId, name);
}

const bytesOf = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

/** Prove the device holds the account private key (the "established device" gate). */
async function establishDevice(
  baseUrl: string,
  token: string,
  accountId: string,
  privateKey: string,
  deviceId: string,
  session: string,
): Promise<void> {
  const challenge = await call(baseUrl, `/api/devices/${deviceId}/establish/challenge`, {
    method: "POST",
    token,
    session,
  });
  expect(challenge.status).toBe(200);
  const proof = await computeEstablishmentProof({
    accountPrivateKey: await importAccountPrivateKey(bytesOf(privateKey)),
    accountPublicKey: await accountPublicKeyFromPrivateKey(bytesOf(privateKey)),
    serverPublicKey: bytesOf(challenge.body!.serverEphemeralPub as string),
    accountId,
    deviceId,
    nonce: bytesOf(challenge.body!.nonce as string),
    challengeId: challenge.body!.challengeId as string,
  });
  const proven = await call(baseUrl, `/api/devices/${deviceId}/establish/proof`, {
    method: "POST",
    token,
    session,
    json: { challengeId: challenge.body!.challengeId, response: b64(proof) },
  });
  expect(proven.status).toBe(200);
}

/** An established device for the primary (owner) account. */
async function ownerDevice(env: ContractEnv): Promise<{ deviceId: string; session: string }> {
  const device = await openDevice(env, "owner-device");
  await establishDevice(env.baseUrl, env.token, env.accountId, env.accountKeys.privateKey, device.deviceId, device.session);
  return device;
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
      `GET ${target.pathname}${target.search} HTTP/1.1`,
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

interface WsClient {
  /** Wait until a decoded JSON text frame satisfies `pred`. */
  waitFor(pred: (message: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  /** Wait until a binary frame (a live message) satisfies `pred`. */
  waitBinary(pred: (payload: Buffer) => boolean, timeoutMs?: number): Promise<Buffer>;
  /** Send one binary WebSocket frame (masked, as a client must). */
  sendBinary(payload: Uint8Array): void;
  /** Start a clean closing handshake; resolves once the server has closed its side. */
  close(): Promise<void>;
  /** Wait for the server's WebSocket close and return its code (null if none). */
  waitClose(timeoutMs?: number): Promise<number | null>;
  destroy(): void;
}

/** A client-to-server frame must be masked (RFC 6455). */
function maskedWsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const masked = Buffer.from(payload);
  for (let index = 0; index < masked.length; index += 1) masked[index] = masked[index]! ^ mask[index & 3]!;
  return Buffer.concat([header, mask, masked]);
}

/**
 * A tiny WebSocket client over `net`: handshake, then read server frames
 * (unmasked) — text (JSON) and close. Enough to observe `vault.updated` and the
 * 4401 close without a third-party client dependency.
 */
function wsConnect(url: string, headers: Record<string, string>): WsClient {
  const target = new URL(url.replace(/^http/, "ws"));
  const socket = connect(Number(target.port), target.hostname);
  const handshake = [
    `GET ${target.pathname}${target.search} HTTP/1.1`,
    `host: ${target.hostname}:${target.port}`,
    "connection: Upgrade",
    "upgrade: websocket",
    `sec-websocket-key: ${b64(randomBytes(16))}`,
    "sec-websocket-version: 13",
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    "",
    "",
  ].join("\r\n");

  let buffer = Buffer.alloc(0);
  let headersDone = false;
  const messages: Array<Record<string, unknown>> = [];
  const messageWaiters: Array<{
    pred: (message: Record<string, unknown>) => boolean;
    resolve: (message: Record<string, unknown>) => void;
  }> = [];
  const binaries: Buffer[] = [];
  const binaryWaiters: Array<{
    pred: (payload: Buffer) => boolean;
    resolve: (payload: Buffer) => void;
  }> = [];
  let closeCode: number | null = null;
  let closedResolved = false;
  let resolveClose: (code: number | null) => void = () => undefined;
  const closed = new Promise<number | null>((resolve) => {
    resolveClose = resolve;
  });

  const finishClose = (code: number | null) => {
    if (closedResolved) return;
    closedResolved = true;
    closeCode = code;
    resolveClose(code);
  };
  const push = (message: Record<string, unknown>) => {
    messages.push(message);
    for (const waiter of [...messageWaiters]) {
      if (waiter.pred(message)) {
        messageWaiters.splice(messageWaiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  };
  const pushBinary = (payload: Buffer) => {
    // Deliver to a waiting expectation, or queue it; a queued frame is consumed
    // by the next match so a later re-join does not read an older `live.joined`.
    const waiter = binaryWaiters.find((candidate) => candidate.pred(payload));
    if (waiter) {
      binaryWaiters.splice(binaryWaiters.indexOf(waiter), 1);
      waiter.resolve(payload);
      return;
    }
    binaries.push(payload);
  };

  socket.on("connect", () => socket.write(handshake));
  socket.on("error", () => undefined);
  socket.on("close", () => finishClose(closeCode));
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (!headersDone) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      buffer = buffer.subarray(end + 4);
      headersDone = true;
    }
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0]! & 0x0f;
      let length = buffer[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + length) return;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x1) {
        try {
          push(JSON.parse(payload.toString("utf8")) as Record<string, unknown>);
        } catch {
          // Ignore non-JSON frames.
        }
      } else if (opcode === 0x2) {
        pushBinary(Buffer.from(payload));
      } else if (opcode === 0x8) {
        finishClose(payload.length >= 2 ? payload.readUInt16BE(0) : null);
        // Complete the closing handshake so the server's own `close` fires
        // (a live peer then sees `live.peer left`).
        try {
          socket.write(maskedWsFrame(0x8, Buffer.from(payload.subarray(0, Math.min(2, payload.length)))));
        } catch {
          // Already gone.
        }
        socket.end();
      }
    }
  });

  return {
    waitFor(pred, timeoutMs = 3000) {
      const existing = messages.find((message) => pred(message));
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = { pred, resolve };
        messageWaiters.push(waiter);
        const timer = setTimeout(() => {
          const index = messageWaiters.indexOf(waiter);
          if (index >= 0) messageWaiters.splice(index, 1);
          reject(new Error("websocket message wait timed out"));
        }, timeoutMs);
        timer.unref?.();
      });
    },
    waitClose(timeoutMs = 3000) {
      return Promise.race([
        closed,
        new Promise<number | null>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("websocket close wait timed out")), timeoutMs);
          timer.unref?.();
        }),
      ]);
    },
    sendBinary(payload) {
      socket.write(maskedWsFrame(0x2, Buffer.from(payload)));
    },
    close() {
      try {
        socket.write(maskedWsFrame(0x8, Buffer.from([0x03, 0xe8]))); // code 1000
      } catch {
        // Already gone.
      }
      return closed.then(() => undefined);
    },
    waitBinary(pred, timeoutMs = 3000) {
      const existing = binaries.findIndex((payload) => pred(payload));
      if (existing >= 0) return Promise.resolve(binaries.splice(existing, 1)[0]!);
      return new Promise((resolve, reject) => {
        const waiter = { pred, resolve };
        binaryWaiters.push(waiter);
        const timer = setTimeout(() => {
          const index = binaryWaiters.indexOf(waiter);
          if (index >= 0) binaryWaiters.splice(index, 1);
          reject(new Error("websocket binary wait timed out"));
        }, timeoutMs);
        timer.unref?.();
      });
    },
    destroy() {
      socket.destroy();
    },
  };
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

      async function ticket(session: string): Promise<string> {
        const issued = await call(env.baseUrl, "/api/ws/ticket", { method: "POST", token: env.token, session });
        expect(issued.status).toBe(201);
        expect(typeof issued.body?.ticket).toBe("string");
        return issued.body!.ticket as string;
      }

      it("issues a one-time ticket that upgrades once, then rejects reuse", async () => {
        const { session } = await openDevice(env, "ws-ticket");
        const t = await ticket(session);
        expect(await probeUpgrade(`${ws()}?ticket=${encodeURIComponent(t)}`, {})).toBe(101);
        expect(await probeUpgrade(`${ws()}?ticket=${encodeURIComponent(t)}`, {})).toBe(401);
      });

      it("ticket socket lifetime follows the minting session, not the 30 s ticket", async () => {
        const { deviceId, session } = await openDevice(env, "ws-ticket-lifetime");
        const t = await ticket(session);
        const socket = wsConnect(`${ws()}?ticket=${encodeURIComponent(t)}`, {});
        try {
          await socket.waitFor((message) => message.status === "ok");
          const delay = await env.wsSocketDelayMs(deviceId);
          expect(delay).not.toBeNull();
          expect(delay!).toBeGreaterThan(35_000);
        } finally {
          socket.destroy();
        }
      });

      it("rejects an expired ticket", async () => {
        const { session } = await openDevice(env, "ws-ticket-expired");
        const t = await ticket(session);
        env.clock.advance(30_001);
        expect(await probeUpgrade(`${ws()}?ticket=${encodeURIComponent(t)}`, {})).toBe(401);
      });

      it("a revoked device's ticket fails", async () => {
        const a = await openDevice(env, "ws-ticket-a");
        const t = await ticket(a.session);
        const revoked = await call(env.baseUrl, `/api/devices/${a.deviceId}`, { method: "DELETE", token: env.token, session: a.session });
        expect(revoked.status).toBe(200);
        expect(await probeUpgrade(`${ws()}?ticket=${encodeURIComponent(t)}`, {})).toBe(401);
      });

      it("a ticket authenticates as its own device, not the header device", async () => {
        const a = await openDevice(env, "ws-ticket-bound-a");
        const b = await openDevice(env, "ws-ticket-bound-b");
        const t = await ticket(a.session);
        const ticketSocket = wsConnect(`${ws()}?ticket=${encodeURIComponent(t)}`, {
          authorization: `Bearer ${env.token}`,
          "x-gumply-device-session": b.session,
        });
        const headerSocket = wsConnect(ws(), {
          authorization: `Bearer ${env.token}`,
          "x-gumply-device-session": b.session,
        });
        try {
          await ticketSocket.waitFor((message) => message.status === "ok");
          await headerSocket.waitFor((message) => message.status === "ok");
          const revoked = await call(env.baseUrl, `/api/devices/${a.deviceId}`, { method: "DELETE", token: env.token, session: a.session });
          expect(revoked.status).toBe(200);
          // The ticket socket is A's, so it closes; B's header socket is not A's.
          expect(await ticketSocket.waitClose()).toBe(4401);
          const stillOpen = await headerSocket.waitClose(300).then(() => "closed", () => "open");
          expect(stillOpen).toBe("open");
        } finally {
          ticketSocket.destroy();
          headerSocket.destroy();
        }
      });

      it("requires the device session to issue a ticket", async () => {
        const issued = await call(env.baseUrl, "/api/ws/ticket", { method: "POST", token: env.token });
        expect(issued.status).toBe(403);
        expect(issued.body?.error).toBe("device_session_required");
      });
    });

    describe("live relay messages", () => {
      const wsUrl = () => `${env.baseUrl}/api/ws`;

      it("closes a revoked device's socket with 4401", async () => {
        const { deviceId, session } = await openDevice(env, "revoke-live");
        const client = wsConnect(wsUrl(), {
          authorization: `Bearer ${env.token}`,
          "x-gumply-device-session": session,
        });
        try {
          await client.waitFor((message) => message.status === "ok");
          const revoked = await call(env.baseUrl, `/api/devices/${deviceId}`, {
            method: "DELETE",
            token: env.token,
            session,
          });
          expect(revoked.status).toBe(200);
          expect(await client.waitClose()).toBe(4401);
        } finally {
          client.destroy();
        }
      });

      it("sends vault.updated {event, vault, seq} on a commit", async () => {
        const { session, vaultId } = await freshVault(env, "relay-commit");
        const client = wsConnect(wsUrl(), {
          authorization: `Bearer ${env.token}`,
          "x-gumply-device-session": session,
        });
        try {
          await client.waitFor((message) => message.status === "ok");
          const committed = await call(env.baseUrl, `/api/vaults/${vaultId}/commits`, {
            method: "POST",
            token: env.token,
            session,
            json: { seq: 1, epoch: 1, clientCommitId: "relay-1", addsBlobs: [], frame: b64(frameFor(1)) },
          });
          expect(committed.status).toBe(201);
          const update = await client.waitFor((message) => message.event === "vault.updated");
          expect(update).toEqual({ event: "vault.updated", vault: vaultId, seq: 1 });
        } finally {
          client.destroy();
        }
      });
    });

    describe("commit log paging", () => {
      it("returns {head, commits:[{seq,epoch,author,frame}]} and pages with after/limit", async () => {
        const { deviceId, session, vaultId } = await freshVault(env, "paging-device");
        for (let seq = 1; seq <= 3; seq += 1) {
          const committed = await call(env.baseUrl, `/api/vaults/${vaultId}/commits`, {
            method: "POST",
            token: env.token,
            session,
            json: { seq, epoch: 1, clientCommitId: `page-${seq}`, addsBlobs: [], frame: b64(frameFor(1)) },
          });
          expect(committed.status).toBe(201);
        }
        const first = await call(env.baseUrl, `/api/vaults/${vaultId}/commits?after=0&limit=2`, {
          token: env.token,
          session,
        });
        expect(first.status).toBe(200);
        expect(first.body?.head).toBe(3);
        const pageOne = first.body?.commits as Array<Record<string, unknown>>;
        expect(pageOne.map((commit) => commit.seq)).toEqual([1, 2]);
        expect(pageOne[0]).toMatchObject({
          seq: 1,
          epoch: 1,
          author: { account: env.accountId, device: deviceId },
        });
        expect(typeof pageOne[0]!.frame).toBe("string");

        const second = await call(env.baseUrl, `/api/vaults/${vaultId}/commits?after=2&limit=2`, {
          token: env.token,
          session,
        });
        expect(second.status).toBe(200);
        expect(second.body?.head).toBe(3);
        const pageTwo = second.body?.commits as Array<Record<string, unknown>>;
        expect(pageTwo.map((commit) => commit.seq)).toEqual([3]);

        // After seq 1, one at a time: seq 2 only, while head stays at 3.
        const middle = await call(env.baseUrl, `/api/vaults/${vaultId}/commits?after=1&limit=1`, {
          token: env.token,
          session,
        });
        expect(middle.status).toBe(200);
        expect(middle.body?.head).toBe(3);
        expect((middle.body?.commits as Array<Record<string, unknown>>).map((commit) => commit.seq)).toEqual([2]);
      });
    });

    describe("device links", () => {
      it("locks approval after three mismatches (429 link_locked)", async () => {
        const { session } = await openDevice(env, "mismatch-device");
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const created = await call(env.baseUrl, "/api/link", {
            method: "POST",
            token: env.token,
            session,
            json: { pkN: b64(new Uint8Array(32).fill(attempt + 1)) },
          });
          expect(created.status).toBe(201);
          const cancelled = await call(env.baseUrl, `/api/link/${created.body!.rid as string}/cancel`, {
            method: "POST",
            token: env.token,
            session,
            json: { reason: "mismatch" },
          });
          expect(cancelled.status).toBe(200);
        }
        const locked = await call(env.baseUrl, "/api/link", {
          method: "POST",
          token: env.token,
          session,
          json: { pkN: b64(new Uint8Array(32).fill(9)) },
        });
        expect(locked.status).toBe(429);
        expect(locked.body?.error).toBe("link_locked");
      });
    });

    describe("membership API (M1)", () => {
      const blob = (n: number) => b64(new Uint8Array([n]));

      async function createVault(session: string): Promise<string> {
        const created = await call(env.baseUrl, "/api/vaults", { method: "POST", token: env.token, session });
        expect(created.status).toBe(201);
        return created.body!.id as string;
      }

      async function invite(ownerSession: string, vaultId: string, accountId: string, role: "edit" | "read") {
        return call(env.baseUrl, `/api/vaults/${vaultId}/invites`, {
          method: "POST",
          token: env.token,
          session: ownerSession,
          json: { accountId, role },
        });
      }

      async function secondDevice() {
        return openDeviceAs(env.baseUrl, env.secondAccount.token, env.secondAccount.accountId, "second-device");
      }

      it("M1-1 lookup gives the same 404 for unknown, not-allowlisted and keyless accounts", async () => {
        const owner = await ownerDevice(env);
        await createVault(owner.session);
        const found = await call(
          env.baseUrl,
          `/api/accounts/lookup?email=${encodeURIComponent(env.secondAccount.email)}`,
          { token: env.token, session: owner.session },
        );
        expect(found.status).toBe(200);
        expect(found.body).toEqual({
          accountId: env.secondAccount.accountId,
          publicKey: env.secondAccount.publicKey,
        });
        for (const email of [env.unknownEmail, env.disallowedEmail, env.keylessAccount.email]) {
          const miss = await call(env.baseUrl, `/api/accounts/lookup?email=${encodeURIComponent(email)}`, {
            token: env.token,
            session: owner.session,
          });
          expect(miss.status, email).toBe(404);
          expect(miss.body).toEqual({ error: "account_not_found" });
        }
      });

      it("M1-1b an invite to an unknown, not-allowlisted or keyless account gives the same 404 and leaves nothing", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        for (const accountId of [crypto.randomUUID(), env.disallowedAccountId, env.keylessAccount.accountId]) {
          const refused = await invite(owner.session, vaultId, accountId, "edit");
          expect(refused.status, accountId).toBe(404);
          expect(refused.body).toEqual({ error: "account_not_found" });
        }
        const members = await call(env.baseUrl, `/api/vaults/${vaultId}/members`, {
          token: env.token,
          session: owner.session,
        });
        expect((members.body?.members as Array<{ accountId: string }>).map((row) => row.accountId)).toEqual([
          env.accountId,
        ]);
      });

      it("M1-9 a pending member row carries its inviteId; M1-10 the vault returns the caller's role", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "read");
        const inviteId = invited.body!.inviteId as string;
        const pending = await call(env.baseUrl, `/api/vaults/${vaultId}/members`, { token: env.token, session: owner.session });
        const pendingRow = (pending.body?.members as Array<{ accountId: string; state: string; inviteId?: string }>)
          .find((row) => row.accountId === env.secondAccount.accountId);
        expect(pendingRow).toMatchObject({ state: "pending", inviteId });
        // M1-10: the vault returns the caller's role (read is asserted in M1-5).
        const vault = await call(env.baseUrl, `/api/vaults/${vaultId}`, { token: env.token, session: owner.session });
        expect(vault.body).toEqual({ id: vaultId, role: "owner", keyEpoch: 1 });
      });

      it("M1-2 only the owner invites, writes another member's wrapping, changes roles and removes", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "edit");
        expect(invited.status).toBe(201);
        const inviteId = invited.body!.inviteId as string;
        const b = await secondDevice();
        const accepted = await call(env.baseUrl, `/api/invites/${inviteId}/accept`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(accepted.status).toBe(200);

        const ownerWrap = await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1/${env.secondAccount.accountId}`, {
          method: "PUT",
          token: env.token,
          session: owner.session,
          json: { blob: blob(1) },
        });
        expect(ownerWrap.status).toBe(200);
        const ownerPatch = await call(env.baseUrl, `/api/vaults/${vaultId}/members/${env.secondAccount.accountId}`, {
          method: "PATCH",
          token: env.token,
          session: owner.session,
          json: { role: "read" },
        });
        expect(ownerPatch.status).toBe(200);

        const forbidden: Array<[string, string, unknown]> = [
          ["POST", `/api/vaults/${vaultId}/invites`, { accountId: env.keylessAccount.accountId, role: "read" }],
          ["PUT", `/api/vaults/${vaultId}/wrappings/1/${env.secondAccount.accountId}`, { blob: blob(2) }],
          ["PATCH", `/api/vaults/${vaultId}/members/${env.secondAccount.accountId}`, { role: "edit" }],
          ["DELETE", `/api/vaults/${vaultId}/members/${env.accountId}`, undefined],
        ];
        for (const [method, path, json] of forbidden) {
          const refused = await call(env.baseUrl, path, {
            method,
            token: env.secondAccount.token,
            session: b.session,
            json,
          });
          expect(refused.status, `${method} ${path}`).toBe(403);
          expect(refused.body?.error).toBe("vault_role_required");
        }

        const removed = await call(env.baseUrl, `/api/vaults/${vaultId}/members/${env.secondAccount.accountId}`, {
          method: "DELETE",
          token: env.token,
          session: owner.session,
        });
        expect(removed.status).toBe(200);
      });

      it("M1-3 a pending member reads only its own wrappings", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "read");
        expect(invited.status).toBe(201);
        const wrap = await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1/${env.secondAccount.accountId}`, {
          method: "PUT",
          token: env.token,
          session: owner.session,
          json: { blob: blob(7) },
        });
        expect(wrap.status).toBe(200);

        const b = await secondDevice();
        const own = await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1`, {
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(own.status).toBe(200);
        expect(own.body).toEqual({ blob: blob(7) });

        const refused: Array<[string, string]> = [
          ["GET", `/api/vaults/${vaultId}`],
          ["GET", `/api/vaults/${vaultId}/commits?after=0&limit=1`],
          ["GET", `/api/vaults/${vaultId}/snapshots/latest`],
          ["GET", `/api/vaults/${vaultId}/blobs/b${"a".repeat(43)}`],
        ];
        for (const [method, path] of refused) {
          const response = await call(env.baseUrl, path, { method, token: env.secondAccount.token, session: b.session });
          expect(response.status, `${method} ${path}`).toBe(404);
          expect(response.body?.error).toBe("vault_not_found");
        }
        const pendingCommit = await call(env.baseUrl, `/api/vaults/${vaultId}/commits`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
          json: { seq: 1, epoch: 1, clientCommitId: "pending-1", addsBlobs: [], frame: b64(frameFor(1)) },
        });
        expect(pendingCommit.status).toBe(404);
        expect(pendingCommit.body?.error).toBe("vault_not_found");

        const list = await call(env.baseUrl, "/api/vaults", { token: env.secondAccount.token, session: b.session });
        expect(list.body?.vaults).toEqual([]);
      });

      it("M1-4a accepting turns the invite into an active membership", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "edit");
        const inviteId = invited.body!.inviteId as string;
        const b = await secondDevice();

        const pending = await call(env.baseUrl, "/api/invites", { token: env.secondAccount.token, session: b.session });
        const pendingRow = (pending.body?.invites as Array<{ id: string; inviterEmail: string | null }>).find(
          (row) => row.id === inviteId,
        );
        expect(pendingRow?.inviterEmail).toBe(env.accountEmail);
        const before = await call(env.baseUrl, "/api/vaults", { token: env.secondAccount.token, session: b.session });
        expect(before.body?.vaults).toEqual([]);

        const accepted = await call(env.baseUrl, `/api/invites/${inviteId}/accept`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(accepted.status).toBe(200);
        expect(accepted.body).toEqual({ vaultId, role: "edit" });
        const after = await call(env.baseUrl, "/api/vaults", { token: env.secondAccount.token, session: b.session });
        expect(after.body?.vaults).toEqual([{ id: vaultId, role: "edit", keyEpoch: 1 }]);
      });

      it("M1-4b declining deletes the invite and its wrappings", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "read");
        const inviteId = invited.body!.inviteId as string;
        await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1/${env.secondAccount.accountId}`, {
          method: "PUT",
          token: env.token,
          session: owner.session,
          json: { blob: blob(3) },
        });
        const b = await secondDevice();
        const declined = await call(env.baseUrl, `/api/invites/${inviteId}/decline`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(declined.status).toBe(200);
        const wrap = await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1`, {
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(wrap.status).toBe(404);
        const invites = await call(env.baseUrl, "/api/invites", { token: env.secondAccount.token, session: b.session });
        expect((invites.body?.invites as Array<{ id: string }>).map((row) => row.id)).not.toContain(inviteId);
        const vaults = await call(env.baseUrl, "/api/vaults", { token: env.secondAccount.token, session: b.session });
        expect((vaults.body?.vaults as Array<{ id: string }>).map((row) => row.id)).not.toContain(vaultId);
      });

      it("M1-4c the owner revoking an invite deletes the invite and its wrappings", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "edit");
        const inviteId = invited.body!.inviteId as string;
        await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1/${env.secondAccount.accountId}`, {
          method: "PUT",
          token: env.token,
          session: owner.session,
          json: { blob: blob(4) },
        });
        const revoked = await call(env.baseUrl, `/api/vaults/${vaultId}/invites/${inviteId}`, {
          method: "DELETE",
          token: env.token,
          session: owner.session,
        });
        expect(revoked.status).toBe(200);
        const b = await secondDevice();
        const wrap = await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1`, {
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(wrap.status).toBe(404);
        const invites = await call(env.baseUrl, "/api/invites", { token: env.secondAccount.token, session: b.session });
        expect((invites.body?.invites as Array<{ id: string }>).map((row) => row.id)).not.toContain(inviteId);
      });

      it("M1-5 a read member reads but cannot commit, snapshot or upload", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "read");
        const inviteId = invited.body!.inviteId as string;
        await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1/${env.secondAccount.accountId}`, {
          method: "PUT",
          token: env.token,
          session: owner.session,
          json: { blob: blob(5) },
        });
        const b = await secondDevice();
        await call(env.baseUrl, `/api/invites/${inviteId}/accept`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
        });

        const commit = await call(env.baseUrl, `/api/vaults/${vaultId}/commits`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
          json: { seq: 1, epoch: 1, clientCommitId: "read-1", addsBlobs: [], frame: b64(frameFor(1)) },
        });
        expect(commit.status).toBe(403);
        expect(commit.body?.error).toBe("vault_role_required");

        const snapshot = await call(env.baseUrl, `/api/vaults/${vaultId}/snapshots/1`, {
          method: "PUT",
          token: env.secondAccount.token,
          session: b.session,
          json: { epoch: 1, liveBlobs: [], container: b64(containerFor(1)) },
        });
        expect(snapshot.status).toBe(403);
        expect(snapshot.body?.error).toBe("vault_role_required");

        const upload = await call(env.baseUrl, `/api/vaults/${vaultId}/blobs/b${"r".repeat(43)}`, {
          method: "PUT",
          token: env.secondAccount.token,
          session: b.session,
          headers: { "content-type": "application/octet-stream", "x-gumply-epoch": "1" },
          raw: containerFor(1),
        });
        expect(upload.status).toBe(403);
        expect(upload.body?.error).toBe("vault_role_required");

        const reads = await call(env.baseUrl, `/api/vaults/${vaultId}/commits?after=0&limit=1`, {
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(reads.status).toBe(200);
        const vault = await call(env.baseUrl, `/api/vaults/${vaultId}`, {
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(vault.status).toBe(200);
        expect(vault.body).toEqual({ id: vaultId, role: "read", keyEpoch: 1 });
      });

      it("M1-5b an active read member may PUT its own wrapping; only the owner writes others", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "read");
        const inviteId = invited.body!.inviteId as string;
        void inviteId;
        const b = await secondDevice();

        // Pending: its own wrapping PUT is a 404 (not a member yet).
        const pending = await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1`, {
          method: "PUT",
          token: env.secondAccount.token,
          session: b.session,
          json: { blob: blob(9) },
        });
        expect(pending.status).toBe(404);
        expect(pending.body?.error).toBe("vault_not_found");

        await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1/${env.secondAccount.accountId}`, {
          method: "PUT",
          token: env.token,
          session: owner.session,
          json: { blob: blob(10) },
        });
        await call(env.baseUrl, `/api/invites/${inviteId}/accept`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
        });
        await establishDevice(env.baseUrl, env.secondAccount.token, env.secondAccount.accountId, env.secondAccount.privateKey, b.deviceId, b.session);

        // Active read member: own wrapping 200, another member's 403.
        const own = await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1`, {
          method: "PUT",
          token: env.secondAccount.token,
          session: b.session,
          json: { blob: blob(11) },
        });
        expect(own.status).toBe(200);
        const other = await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1/${env.accountId}`, {
          method: "PUT",
          token: env.secondAccount.token,
          session: b.session,
          json: { blob: blob(12) },
        });
        expect(other.status).toBe(403);
        expect(other.body?.error).toBe("vault_role_required");
      });

      it("M1-6 removal closes the socket, deletes wrappings and keeps old commits' author", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "edit");
        const inviteId = invited.body!.inviteId as string;
        await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1/${env.secondAccount.accountId}`, {
          method: "PUT",
          token: env.token,
          session: owner.session,
          json: { blob: blob(6) },
        });
        const b = await secondDevice();
        await call(env.baseUrl, `/api/invites/${inviteId}/accept`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
        });
        const committed = await call(env.baseUrl, `/api/vaults/${vaultId}/commits`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
          json: { seq: 1, epoch: 1, clientCommitId: "removed-commit", addsBlobs: [], frame: b64(frameFor(1)) },
        });
        expect(committed.status).toBe(201);

        const client = wsConnect(`${env.baseUrl}/api/ws`, {
          authorization: `Bearer ${env.secondAccount.token}`,
          "x-gumply-device-session": b.session,
        });
        try {
          await client.waitFor((message) => message.status === "ok");
          const removed = await call(env.baseUrl, `/api/vaults/${vaultId}/members/${env.secondAccount.accountId}`, {
            method: "DELETE",
            token: env.token,
            session: owner.session,
          });
          expect(removed.status).toBe(200);
          expect(await client.waitClose()).toBe(4403);
        } finally {
          client.destroy();
        }

        const vault = await call(env.baseUrl, `/api/vaults/${vaultId}`, {
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(vault.status).toBe(404);
        const wrap = await call(env.baseUrl, `/api/vaults/${vaultId}/wrappings/1`, {
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(wrap.status).toBe(404);

        const log = await call(env.baseUrl, `/api/vaults/${vaultId}/commits?after=0&limit=10`, {
          token: env.token,
          session: owner.session,
        });
        expect(log.status).toBe(200);
        const rows = log.body?.commits as Array<{ seq: number; author: { account: string; device: string } }>;
        expect(rows.find((row) => row.seq === 1)?.author).toEqual({
          account: env.secondAccount.accountId,
          device: b.deviceId,
        });
      });

      it("M1-6b a member leaving ends its own access", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        const invited = await invite(owner.session, vaultId, env.secondAccount.accountId, "edit");
        const inviteId = invited.body!.inviteId as string;
        const b = await secondDevice();
        await call(env.baseUrl, `/api/invites/${inviteId}/accept`, {
          method: "POST",
          token: env.secondAccount.token,
          session: b.session,
        });
        const left = await call(env.baseUrl, `/api/vaults/${vaultId}/members/${env.secondAccount.accountId}`, {
          method: "DELETE",
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(left.status).toBe(200);
        const vault = await call(env.baseUrl, `/api/vaults/${vaultId}`, {
          token: env.secondAccount.token,
          session: b.session,
        });
        expect(vault.status).toBe(404);
      });

      it("M1-7 rotate requires a wrapping for active and pending members", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        await invite(owner.session, vaultId, env.secondAccount.accountId, "edit");

        const incomplete = await call(env.baseUrl, `/api/vaults/${vaultId}/rotate`, {
          method: "POST",
          token: env.token,
          session: owner.session,
          json: {
            from: 1,
            wrappings: [{ member: env.accountId, blob: blob(11) }],
          },
        });
        expect(incomplete.status).toBe(400);
        expect(incomplete.body?.error).toBe("wrappings_incomplete");

        const rotated = await call(env.baseUrl, `/api/vaults/${vaultId}/rotate`, {
          method: "POST",
          token: env.token,
          session: owner.session,
          json: {
            from: 1,
            wrappings: [
              { member: env.accountId, blob: blob(11) },
              { member: env.secondAccount.accountId, blob: blob(12) },
            ],
          },
        });
        expect(rotated.status).toBe(200);
        expect(rotated.body).toEqual({ id: vaultId, keyEpoch: 2 });
      });

      it("M1-8 vault.updated reaches active members' devices and no pending one", async () => {
        const owner = await ownerDevice(env);
        const vaultId = await createVault(owner.session);
        await invite(owner.session, vaultId, env.secondAccount.accountId, "read");

        const pendingDevice = await openDeviceAs(
          env.baseUrl,
          env.secondAccount.token,
          env.secondAccount.accountId,
          "pending-device",
        );
        const ownerSocket = wsConnect(`${env.baseUrl}/api/ws`, {
          authorization: `Bearer ${env.token}`,
          "x-gumply-device-session": owner.session,
        });
        const pendingSocket = wsConnect(`${env.baseUrl}/api/ws`, {
          authorization: `Bearer ${env.secondAccount.token}`,
          "x-gumply-device-session": pendingDevice.session,
        });
        try {
          await ownerSocket.waitFor((message) => message.status === "ok");
          await pendingSocket.waitFor((message) => message.status === "ok");
          const committed = await call(env.baseUrl, `/api/vaults/${vaultId}/commits`, {
            method: "POST",
            token: env.token,
            session: owner.session,
            json: { seq: 1, epoch: 1, clientCommitId: "active-only", addsBlobs: [], frame: b64(frameFor(1)) },
          });
          expect(committed.status).toBe(201);
          const update = await ownerSocket.waitFor((message) => message.event === "vault.updated");
          expect(update).toEqual({ event: "vault.updated", vault: vaultId, seq: 1 });
          await expect(
            pendingSocket.waitFor((message) => message.event === "vault.updated", 400),
          ).rejects.toThrow();
        } finally {
          ownerSocket.destroy();
          pendingSocket.destroy();
        }
      });
    });

    describe("live rooms (L-S1)", () => {
      const LIVE = {
        join: 1,
        update: 2,
        awareness: 3,
        leave: 4,
        end: 5,
        snapshot: 6,
        joined: 101,
        updateOut: 102,
        awarenessOut: 103,
        peer: 104,
        ended: 105,
        error: 200,
      } as const;
      const liveUrl = () => `${env.baseUrl}/api/ws`;
      const HOUR = 60 * 60 * 1000;

      function liveEncode(type: number, header: unknown, body?: Uint8Array): Buffer {
        const json = Buffer.from(JSON.stringify(header));
        const payload = body ? Buffer.from(body) : Buffer.alloc(0);
        const out = Buffer.alloc(5 + json.length + payload.length);
        out[0] = type;
        out.writeUInt32BE(json.length, 1);
        json.copy(out, 5);
        payload.copy(out, 5 + json.length);
        return out;
      }
      function liveDecode(bytes: Buffer): { type: number; header: Record<string, any>; body: Buffer } {
        const type = bytes[0]!;
        const length = bytes.readUInt32BE(1);
        const header = JSON.parse(bytes.subarray(5, 5 + length).toString("utf8")) as Record<string, any>;
        return { type, header, body: bytes.subarray(5 + length) };
      }
      async function liveKey(): Promise<CryptoKey> {
        return crypto.subtle.importKey("raw", randomBytes(32), "AES-GCM", false, ["encrypt", "decrypt"]);
      }
      async function makeFrame(options: {
        key: CryptoKey;
        epoch: number;
        account: string;
        device: string;
        vault: string;
        file: string;
        session: string;
        counter: number;
        kind: number;
        payload?: Uint8Array;
      }): Promise<Uint8Array> {
        return encryptLiveFrame({
          frameKey: options.key,
          epoch: options.epoch,
          sender: { account: options.account, device: options.device },
          vaultId: options.vault,
          fileId: options.file,
          sessionId: options.session,
          counter: options.counter,
          kind: options.kind as 0 | 1 | 2 | 3,
          payload: options.payload ?? new Uint8Array([1, 2, 3, 4]),
        });
      }
      async function liveClient(token: string, session: string): Promise<WsClient> {
        const client = wsConnect(liveUrl(), {
          authorization: `Bearer ${token}`,
          "x-gumply-device-session": session,
        });
        await client.waitFor((message) => message.status === "ok");
        return client;
      }
      async function joinLive(client: WsClient, vault: string, fileId: string, sessionId?: string) {
        client.sendBinary(liveEncode(LIVE.join, { vault, fileId, ...(sessionId ? { sessionId } : {}) }));
        const payload = await client.waitBinary((bytes) => liveDecode(bytes).type === LIVE.joined);
        return liveDecode(payload).header as {
          sessionId: string;
          seed: boolean;
          updates: string[];
          snapshot: string | null;
        };
      }
      /**
       * The next live.error, with `status` and `error`. `echo`: what it must also carry from the
       * refused request. A client tells a refused join from a refused update only by the echoed
       * `type` and `id` (#k45ep9f4): a refused rejoin ends the page, anything else is only logged.
       */
      async function expectError(client: WsClient, status: number, error: string, echo?: { type: number; id: string; sessionId?: string }): Promise<void> {
        const payload = await client.waitBinary((bytes) => liveDecode(bytes).type === LIVE.error);
        expect(liveDecode(payload).header).toMatchObject({ status, error, ...echo });
      }
      async function newVault(session: string): Promise<string> {
        const created = await call(env.baseUrl, "/api/vaults", { method: "POST", token: env.token, session });
        expect(created.status).toBe(201);
        return created.body!.id as string;
      }

      it("L-S1-1 two devices join one file: one session, first seed, then the stored updates in order", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "live-a");
        const b = await openDeviceAs(env.baseUrl, env.token, env.accountId, "live-b");
        const vault = await newVault(a.session);
        const file = "file-1";
        const key = await liveKey();
        const ca = await liveClient(env.token, a.session);
        const cb = await liveClient(env.token, b.session);
        try {
          const ja = await joinLive(ca, vault, file);
          expect(ja.seed).toBe(true);
          const u1 = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter: 0, kind: LIVE_KIND_Y_UPDATE });
          const u2 = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter: 1, kind: LIVE_KIND_Y_UPDATE });
          ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId }, u1));
          ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId }, u2));
          const stored = await joinLive(ca, vault, file, ja.sessionId);
          expect(stored.sessionId).toBe(ja.sessionId);
          expect(stored.updates).toEqual([b64(u1), b64(u2)]);

          const jb = await joinLive(cb, vault, file);
          expect(jb.seed).toBe(false);
          expect(jb.sessionId).toBe(ja.sessionId);
          expect(jb.updates).toEqual([b64(u1), b64(u2)]);
        } finally {
          ca.destroy();
          cb.destroy();
        }
      });

      it("L-S1-2 updates and awareness fan out to others, never echo, and awareness is not stored", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "fan-a");
        const b = await openDeviceAs(env.baseUrl, env.token, env.accountId, "fan-b");
        const c = await openDeviceAs(env.baseUrl, env.token, env.accountId, "fan-c");
        const vault = await newVault(a.session);
        const file = "file-fan";
        const key = await liveKey();
        const ca = await liveClient(env.token, a.session);
        const cb = await liveClient(env.token, b.session);
        const cc = await liveClient(env.token, c.session);
        try {
          const ja = await joinLive(ca, vault, file);
          await joinLive(cb, vault, file);

          const u1 = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter: 0, kind: LIVE_KIND_Y_UPDATE });
          ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId }, u1));
          const echoed = await cb.waitBinary((bytes) => liveDecode(bytes).type === LIVE.updateOut);
          expect(liveDecode(echoed).body.equals(Buffer.from(u1))).toBe(true);
          await expect(
            ca.waitBinary((bytes) => liveDecode(bytes).type === LIVE.updateOut, 300),
          ).rejects.toThrow();

          const awareness = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter: 1, kind: LIVE_KIND_AWARENESS });
          ca.sendBinary(liveEncode(LIVE.awareness, { vault, sessionId: ja.sessionId }, awareness));
          const seen = await cb.waitBinary((bytes) => liveDecode(bytes).type === LIVE.awarenessOut);
          expect(liveDecode(seen).body.equals(Buffer.from(awareness))).toBe(true);
          await expect(
            ca.waitBinary((bytes) => liveDecode(bytes).type === LIVE.awarenessOut, 300),
          ).rejects.toThrow();

          const jc = await joinLive(cc, vault, file);
          expect(jc.updates).toEqual([b64(u1)]);
        } finally {
          ca.destroy();
          cb.destroy();
          cc.destroy();
        }
      });

      it("L-S1-3 a read member cannot send, a non-member cannot join, a mismatched sender is refused", async () => {
        // Non-member join → 404.
        const owner = await openDeviceAs(env.baseUrl, env.token, env.accountId, "guard-owner");
        const vault = await newVault(owner.session);
        const outsider = await openDeviceAs(env.baseUrl, env.secondAccount.token, env.secondAccount.accountId, "outsider");
        const co = await liveClient(env.secondAccount.token, outsider.session);
        try {
          co.sendBinary(liveEncode(LIVE.join, { vault, fileId: "nope", id: "join-outsider" }));
          await expectError(co, 404, "vault_not_found", { type: LIVE.join, id: "join-outsider" });
        } finally {
          co.destroy();
        }

        // A read member may join but not send.
        const established = await ownerDevice(env);
        const readVault = await newVault(established.session);
        const invited = await call(env.baseUrl, `/api/vaults/${readVault}/invites`, {
          method: "POST",
          token: env.token,
          session: established.session,
          json: { accountId: env.secondAccount.accountId, role: "read" },
        });
        expect(invited.status).toBe(201);
        const reader = await openDeviceAs(env.baseUrl, env.secondAccount.token, env.secondAccount.accountId, "reader");
        await call(env.baseUrl, `/api/invites/${invited.body!.inviteId as string}/accept`, {
          method: "POST",
          token: env.secondAccount.token,
          session: reader.session,
        });
        const cr = await liveClient(env.secondAccount.token, reader.session);
        try {
          const jr = await joinLive(cr, readVault, "file-read");
          const key = await liveKey();
          const send = await makeFrame({ key, epoch: 1, account: env.secondAccount.accountId, device: reader.deviceId, vault: readVault, file: "file-read", session: jr.sessionId, counter: 0, kind: LIVE_KIND_Y_UPDATE });
          cr.sendBinary(liveEncode(LIVE.update, { vault: readVault, sessionId: jr.sessionId, id: "update-reader" }, send));
          await expectError(cr, 403, "vault_role_required", { type: LIVE.update, id: "update-reader" });
          const presence = await makeFrame({ key, epoch: 1, account: env.secondAccount.accountId, device: reader.deviceId, vault: readVault, file: "file-read", session: jr.sessionId, counter: 1, kind: LIVE_KIND_AWARENESS });
          cr.sendBinary(liveEncode(LIVE.awareness, { vault: readVault, sessionId: jr.sessionId }, presence));
          await expectError(cr, 403, "vault_role_required");
        } finally {
          cr.destroy();
        }

        // A frame whose header sender isn't the socket's device → 403.
        const mismatchVault = await newVault(owner.session);
        const cm = await liveClient(env.token, owner.session);
        try {
          const jm = await joinLive(cm, mismatchVault, "file-mismatch");
          const key = await liveKey();
          const wrong = await makeFrame({ key, epoch: 1, account: env.accountId, device: "some-other-device", vault: mismatchVault, file: "file-mismatch", session: jm.sessionId, counter: 0, kind: LIVE_KIND_Y_UPDATE });
          cm.sendBinary(liveEncode(LIVE.update, { vault: mismatchVault, sessionId: jm.sessionId }, wrong));
          await expectError(cm, 403, "frame_sender_mismatch");
        } finally {
          cm.destroy();
        }
      });

      it("L-S1-3c a connection that did not join the session cannot send to it", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "unjoined-a");
        const b = await openDeviceAs(env.baseUrl, env.token, env.accountId, "unjoined-b");
        const vault = await newVault(a.session);
        const file = "file-unjoined";
        const key = await liveKey();
        const ca = await liveClient(env.token, a.session);
        const cb = await liveClient(env.token, b.session);
        try {
          const ja = await joinLive(ca, vault, file);
          const frame = await makeFrame({ key, epoch: 1, account: env.accountId, device: b.deviceId, vault, file, session: ja.sessionId, counter: 0, kind: LIVE_KIND_Y_UPDATE });
          cb.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId, id: "update-unjoined" }, frame));
          await expectError(cb, 403, "not_joined", { type: LIVE.update, id: "update-unjoined" });
        } finally {
          ca.destroy();
          cb.destroy();
        }
      });

      it("L-S1-3d a refused join echoes type live.join and the join's id, so a client can tell it from a refused update", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "refused-a");
        const vault = await newVault(a.session);
        const ca = await liveClient(env.token, a.session);
        try {
          // A rejoin to a room that is gone (ended or expired while this device was cut off).
          ca.sendBinary(liveEncode(LIVE.join, { vault, fileId: "file-gone", sessionId: "no-such-session", id: "rejoin-gone" }));
          await expectError(ca, 404, "session_not_found", { type: LIVE.join, id: "rejoin-gone", sessionId: "no-such-session" });

          // A rejoin naming a room of another file.
          const other = await joinLive(ca, vault, "file-other");
          ca.sendBinary(liveEncode(LIVE.join, { vault, fileId: "file-mine", sessionId: other.sessionId, id: "rejoin-wrong-file" }));
          await expectError(ca, 404, "session_not_found", { type: LIVE.join, id: "rejoin-wrong-file" });

          // A vault this account isn't a member of (any more).
          ca.sendBinary(liveEncode(LIVE.join, { vault: "no-such-vault", fileId: "file-x", id: "join-not-member" }));
          await expectError(ca, 404, "vault_not_found", { type: LIVE.join, id: "join-not-member" });
        } finally {
          ca.destroy();
        }
      });

      it("L-S1-3e a read member joining a new file first does not keep the next editor from seeding it", async () => {
        // #vk3am832: the reader opens the shared page before the owner. The room it creates has no
        // seed yet and the reader cannot send one (seed false: it only listens); the next device
        // that may write must get the seed role in the same room, or the reader waits forever for a
        // first text nobody sends.
        const established = await ownerDevice(env);
        const vault = await newVault(established.session);
        const invited = await call(env.baseUrl, `/api/vaults/${vault}/invites`, {
          method: "POST",
          token: env.token,
          session: established.session,
          json: { accountId: env.secondAccount.accountId, role: "read" },
        });
        expect(invited.status).toBe(201);
        const reader = await openDeviceAs(env.baseUrl, env.secondAccount.token, env.secondAccount.accountId, "seed-reader");
        await call(env.baseUrl, `/api/invites/${invited.body!.inviteId as string}/accept`, {
          method: "POST",
          token: env.secondAccount.token,
          session: reader.session,
        });
        const cr = await liveClient(env.secondAccount.token, reader.session);
        const ce = await liveClient(env.token, established.session);
        const file = "file-reader-first";
        const key = await liveKey();
        try {
          const jr = await joinLive(cr, vault, file);
          expect(jr.seed).toBe(false);
          const je = await joinLive(ce, vault, file);
          expect(je.seed).toBe(true);
          expect(je.sessionId).toBe(jr.sessionId);

          const update = await makeFrame({ key, epoch: 1, account: env.accountId, device: established.deviceId, vault, file, session: je.sessionId, counter: 0, kind: LIVE_KIND_Y_UPDATE });
          ce.sendBinary(liveEncode(LIVE.update, { vault, sessionId: je.sessionId }, update));
          const seen = await cr.waitBinary((bytes) => liveDecode(bytes).type === LIVE.updateOut);
          expect(liveDecode(seen).header).toMatchObject({ vault, sessionId: je.sessionId });

          const later = await liveClient(env.token, established.session);
          try {
            const jl = await joinLive(later, vault, file);
            expect(jl.seed).toBe(false);
            expect(jl.sessionId).toBe(je.sessionId);
            expect(jl.updates).toEqual([b64(update)]);
          } finally {
            later.destroy();
          }
        } finally {
          cr.destroy();
          ce.destroy();
        }

        /** Join until the empty room's seed has been released to this editor (no fixed sleep). */
        const joinUntilSeed = async (client: WsClient, fileId: string) => {
          let joined = await joinLive(client, vault, fileId);
          for (let attempt = 0; attempt < 400 && !joined.seed; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            joined = await joinLive(client, vault, fileId);
          }
          return joined;
        };

        // A writer that gets the seed and leaves before sending it frees the empty room for the
        // next editor, instead of leaving a room that can never be seeded.
        const first = await liveClient(env.token, established.session);
        const second = await liveClient(env.token, established.session);
        const file2 = "file-seeder-left";
        try {
          const j1 = await joinLive(first, vault, file2);
          expect(j1.seed).toBe(true);
          first.sendBinary(liveEncode(LIVE.leave, { vault, sessionId: j1.sessionId }));
          first.destroy();
          const j2 = await joinUntilSeed(second, file2);
          expect(j2.seed).toBe(true);
          expect(j2.sessionId).toBe(j1.sessionId);
        } finally {
          first.destroy();
          second.destroy();
        }

        // A writer's seed frame is lost (its socket drops with no live.leave, so handleLiveClose
        // releases the seed), a second writer seeds the room, then the first writer rejoins: its
        // own update still goes into the room beside the second writer's seed, so neither writer's
        // text is lost (#vk3am832).
        const secondDevice = await openDevice(env, "seed-second");
        const lost = await liveClient(env.token, established.session);
        const winner = await liveClient(env.token, secondDevice.session);
        const rejoined = await liveClient(env.token, established.session);
        const file3 = "file-seed-lost";
        try {
          const jA = await joinLive(lost, vault, file3);
          expect(jA.seed).toBe(true);
          lost.destroy();
          const jB = await joinUntilSeed(winner, file3);
          expect(jB.seed).toBe(true);
          expect(jB.sessionId).toBe(jA.sessionId);
          const frameB = await makeFrame({ key, epoch: 1, account: env.accountId, device: secondDevice.deviceId, vault, file: file3, session: jB.sessionId, counter: 0, kind: LIVE_KIND_Y_UPDATE });
          winner.sendBinary(liveEncode(LIVE.update, { vault, sessionId: jB.sessionId }, frameB));
          const storedB = await joinLive(winner, vault, file3, jB.sessionId);
          expect(storedB.updates).toEqual([b64(frameB)]);

          const jA2 = await joinLive(rejoined, vault, file3);
          expect(jA2.seed).toBe(false);
          expect(jA2.sessionId).toBe(jB.sessionId);
          expect(jA2.updates).toEqual([b64(frameB)]);
          const frameA = await makeFrame({ key, epoch: 1, account: env.accountId, device: established.deviceId, vault, file: file3, session: jA2.sessionId, counter: 1, kind: LIVE_KIND_Y_UPDATE });
          rejoined.sendBinary(liveEncode(LIVE.update, { vault, sessionId: jA2.sessionId }, frameA));
          const stored = await joinLive(rejoined, vault, file3, jA2.sessionId);
          expect(stored.updates).toEqual([b64(frameB), b64(frameA)]);
        } finally {
          lost.destroy();
          winner.destroy();
          rejoined.destroy();
        }
      });

      it("L-S1-4 N updates add N to the vault's frame counter", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "counter-a");
        const vault = await newVault(a.session);
        const file = "file-counter";
        const key = await liveKey();
        const ca = await liveClient(env.token, a.session);
        try {
          const ja = await joinLive(ca, vault, file);
          expect(await env.frameCounter(vault, 1)).toBe(0);
          for (let counter = 0; counter < 4; counter += 1) {
            const update = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter, kind: LIVE_KIND_Y_UPDATE });
            ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId }, update));
          }
          const stored = await joinLive(ca, vault, file, ja.sessionId);
          expect(stored.updates).toHaveLength(4);
          expect(await env.frameCounter(vault, 1)).toBe(4);
        } finally {
          ca.destroy();
        }
      });

      it("L-S1-3b a header id over the L-C1 128-byte cap is refused", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "cap-a");
        const vault = await newVault(a.session);
        const file = "file-cap";
        const ca = await liveClient(env.token, a.session);
        try {
          const ja = await joinLive(ca, vault, file);
          const account = Buffer.from(env.accountId, "utf8");
          const device = Buffer.alloc(200, 0x61);
          // L-C1b layout: [magic 3][epoch][counter][account][device][nonce][tag].
          const header = Buffer.alloc(1 + 4 + 4 + 4 + account.length + 4 + device.length);
          let offset = 0;
          header[offset++] = 3; // LIVE_FRAME_MAGIC
          header.writeUInt32BE(1, offset);
          offset += 4;
          header.writeUInt32BE(0, offset); // counter
          offset += 4;
          header.writeUInt32BE(account.length, offset);
          offset += 4;
          account.copy(header, offset);
          offset += account.length;
          header.writeUInt32BE(device.length, offset);
          offset += 4;
          device.copy(header, offset);
          const frame = Buffer.concat([header, Buffer.alloc(12), Buffer.alloc(16)]);
          ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId }, frame));
          await expectError(ca, 403, "bad_live_frame");
        } finally {
          ca.destroy();
        }
      });

      it("L-S1-3d a live frame with the old magic 2 is refused (L-C1b)", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "magic-a");
        const vault = await newVault(a.session);
        const file = "file-magic";
        const ca = await liveClient(env.token, a.session);
        try {
          const ja = await joinLive(ca, vault, file);
          const account = Buffer.from(env.accountId, "utf8");
          const device = Buffer.from(a.deviceId, "utf8");
          const header = Buffer.alloc(1 + 4 + 4 + 4 + account.length + 4 + device.length);
          let offset = 0;
          header[offset++] = 2; // the old magic
          header.writeUInt32BE(1, offset);
          offset += 4;
          header.writeUInt32BE(0, offset);
          offset += 4;
          header.writeUInt32BE(account.length, offset);
          offset += 4;
          account.copy(header, offset);
          offset += account.length;
          header.writeUInt32BE(device.length, offset);
          offset += 4;
          device.copy(header, offset);
          const frame = Buffer.concat([header, Buffer.alloc(12), Buffer.alloc(16)]);
          ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId }, frame));
          await expectError(ca, 403, "bad_live_frame");
        } finally {
          ca.destroy();
        }
      });

      it("L-S1-5 live.end only accepts a commit by the ending device at or after the session start", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "end-a");
        const b = await openDeviceAs(env.baseUrl, env.token, env.accountId, "end-b");
        const vault = await newVault(a.session);
        const file = "file-end";
        const ca = await liveClient(env.token, a.session);
        const cb = await liveClient(env.token, b.session);
        try {
          const ja = await joinLive(ca, vault, file);
          await joinLive(cb, vault, file);

          cb.sendBinary(liveEncode(LIVE.end, { vault, sessionId: ja.sessionId, seq: 1 }));
          await expectError(cb, 403, "invalid_live_end");

          const committed = await call(env.baseUrl, `/api/vaults/${vault}/commits`, {
            method: "POST",
            token: env.token,
            session: a.session,
            json: { seq: 1, epoch: 1, clientCommitId: "live-end-1", addsBlobs: [], frame: b64(frameFor(1)) },
          });
          expect(committed.status).toBe(201);

          // The commit's author is A's device, so B may not end with it.
          cb.sendBinary(liveEncode(LIVE.end, { vault, sessionId: ja.sessionId, seq: 1 }));
          await expectError(cb, 403, "invalid_live_end");

          ca.sendBinary(liveEncode(LIVE.end, { vault, sessionId: ja.sessionId, seq: 1 }));
          const ended = await cb.waitBinary((bytes) => liveDecode(bytes).type === LIVE.ended);
          expect(liveDecode(ended).header).toMatchObject({ sessionId: ja.sessionId, seq: 1 });

          const fresh = await joinLive(cb, vault, file);
          expect(fresh.seed).toBe(true);
          expect(fresh.sessionId).not.toBe(ja.sessionId);
          expect(fresh.updates).toEqual([]);
        } finally {
          ca.destroy();
          cb.destroy();
        }
      });

      it("L-S1-6 connected idle devices keep a session alive; an empty one is dropped after 24 h", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "idle-a");
        const b = await openDeviceAs(env.baseUrl, env.token, env.accountId, "idle-b");
        const c = await openDeviceAs(env.baseUrl, env.token, env.accountId, "idle-c");
        const vault = await newVault(a.session);
        const file = "file-idle";
        const ca = await liveClient(env.token, a.session);
        const cb = await liveClient(env.token, b.session);
        const cc = await liveClient(env.token, c.session);
        let first = { sessionId: "", seed: false };
        try {
          first = await joinLive(ca, vault, file);
          await joinLive(cb, vault, file);
          env.clock.advance(25 * HOUR);
          // Two idle but connected devices: a third joins the SAME session.
          const third = await joinLive(cc, vault, file);
          expect(third.seed).toBe(false);
          expect(third.sessionId).toBe(first.sessionId);
        } finally {
          await cc.close();
          await ca.close();
          await cb.close();
        }

        // The room is now empty. Let every server close handler run, then 25 h
        // later a new join must get a fresh session.
        await new Promise((resolve) => setTimeout(resolve, 25));
        env.clock.advance(25 * HOUR);
        const d = await openDeviceAs(env.baseUrl, env.token, env.accountId, "idle-d");
        const cd = await liveClient(env.token, d.session);
        try {
          const fresh = await joinLive(cd, vault, file);
          expect(fresh.seed).toBe(true);
        } finally {
          cd.destroy();
        }
      });

      it("L-S1-11 without a snapshot a room keeps every update and baseIndex stays 0 for as long as it lives", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "keep-a");
        const b = await openDeviceAs(env.baseUrl, env.token, env.accountId, "keep-b");
        const vault = await newVault(a.session);
        const file = "file-keep";
        const key = await liveKey();
        const ca = await liveClient(env.token, a.session);
        const cb = await liveClient(env.token, b.session);
        const cc = await liveClient(env.token, (await openDeviceAs(env.baseUrl, env.token, env.accountId, "keep-c")).session);
        try {
          const ja = await joinLive(ca, vault, file);
          await joinLive(cb, vault, file);
          const frames: Uint8Array[] = [];
          for (let counter = 0; counter < 3; counter += 1) {
            const frame = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter, kind: LIVE_KIND_Y_UPDATE });
            frames.push(frame);
            ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId }, frame));
            await cb.waitBinary((bytes) => liveDecode(bytes).type === LIVE.updateOut);
          }
          // A connected room outlives the 24 h empty-room cleanup; its updates are not pruned by age.
          env.clock.advance(25 * HOUR);
          const fresh = await joinLive(cc, vault, file);
          expect(fresh.seed).toBe(false);
          expect(fresh.sessionId).toBe(ja.sessionId);
          expect(fresh.baseIndex).toBe(0);
          expect(fresh.snapshot).toBeNull();
          expect(fresh.updates).toEqual(frames.map(b64));
        } finally {
          ca.destroy();
          cb.destroy();
          cc.destroy();
        }
      });

      it("L-S1-12 a room refuses an update past its 16 MB limit with 409 live_session_full, keeping the stored updates and serving them all", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "full-a");
        const b = await openDeviceAs(env.baseUrl, env.token, env.accountId, "full-b");
        const vault = await newVault(a.session);
        const file = "file-full";
        const key = await liveKey();
        const ca = await liveClient(env.token, a.session);
        const cb = await liveClient(env.token, b.session);
        try {
          const ja = await joinLive(ca, vault, file);
          await joinLive(cb, vault, file);
          const LIMIT = 16 * 1024 * 1024;
          const frames: Uint8Array[] = [];
          let refusedIndex = -1;
          let refusedFrame: Uint8Array | null = null;
          for (let counter = 0; counter < 20; counter += 1) {
            // ~2 MiB per update, so the limit is reached in a handful of frames.
            const frame = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter, kind: LIVE_KIND_Y_UPDATE, payload: new Uint8Array(2 * 1024 * 1024) });
            const id = `full-${counter}`;
            ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId, id }, frame));
            const accepted = cb.waitBinary((bytes) => {
              const message = liveDecode(bytes);
              return message.type === LIVE.updateOut && message.header.index === counter;
            }).then(() => "accepted" as const, () => "none" as const);
            const refused = ca.waitBinary((bytes) => {
              const message = liveDecode(bytes);
              return message.type === LIVE.error && message.header.id === id;
            }).then((bytes) => ({ kind: "refused" as const, header: liveDecode(bytes).header }), () => ({ kind: "none" as const }));
            const outcome = await Promise.race([accepted, refused]);
            if (outcome === "accepted") {
              frames.push(frame);
              continue;
            }
            expect(outcome).toMatchObject({ kind: "refused" });
            if (outcome === "none" || outcome.kind !== "refused") throw new Error("update was neither accepted nor refused");
            expect(outcome.header).toMatchObject({ status: 409, error: "live_session_full", type: LIVE.update, id, sessionId: ja.sessionId });
            refusedIndex = counter;
            refusedFrame = frame;
            break;
          }
          expect(refusedIndex).toBeGreaterThan(0);
          expect(refusedFrame).not.toBeNull();
          const acceptedBytes = frames.reduce((total, frame) => total + frame.length, 0);
          expect(acceptedBytes).toBeLessThanOrEqual(LIMIT);
          expect(acceptedBytes + refusedFrame!.length).toBeGreaterThan(LIMIT);
          // The refused frame is not stored; every accepted update is still served from index 0.
          const stored = await joinLive(cb, vault, file, ja.sessionId);
          expect(stored.baseIndex).toBe(0);
          expect(stored.snapshot).toBeNull();
          expect(stored.updates).toEqual(frames.map(b64));
        } finally {
          ca.destroy();
          cb.destroy();
        }
      });

      it("L-S1-7 snapshots use absolute indices, so racing compaction loses no update", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "snap-a");
        const b = await openDeviceAs(env.baseUrl, env.token, env.accountId, "snap-b");
        const vault = await newVault(a.session);
        const file = "file-snap";
        const key = await liveKey();
        const ca = await liveClient(env.token, a.session);
        const cb = await liveClient(env.token, b.session);
        try {
          const ja = await joinLive(ca, vault, file);
          for (let counter = 0; counter < 10; counter += 1) {
            const update = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter, kind: LIVE_KIND_Y_UPDATE });
            ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId }, update));
          }
          const stored = await joinLive(ca, vault, file, ja.sessionId);
          expect(stored.baseIndex).toBe(0);
          expect(stored.updates).toHaveLength(10);

          // A lower-coverage snapshot lands first, then a higher one (the race).
          const low = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter: 10, kind: LIVE_KIND_SNAPSHOT, payload: new Uint8Array([1]) });
          ca.sendBinary(liveEncode(LIVE.snapshot, { vault, sessionId: ja.sessionId, upTo: 4 }, low));
          const afterLow = await joinLive(ca, vault, file, ja.sessionId);
          expect(afterLow.snapshot).toBe(b64(low));
          expect(afterLow.baseIndex).toBe(4);
          expect(afterLow.updates).toHaveLength(6);

          // Backwards or past-the-next-index snapshots are refused.
          const oldFrame = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter: 11, kind: LIVE_KIND_SNAPSHOT });
          ca.sendBinary(liveEncode(LIVE.snapshot, { vault, sessionId: ja.sessionId, upTo: 2 }, oldFrame));
          await expectError(ca, 409, "snapshot_conflict");
          ca.sendBinary(liveEncode(LIVE.snapshot, { vault, sessionId: ja.sessionId, upTo: 11 }, oldFrame));
          await expectError(ca, 409, "snapshot_conflict");

          const high = await makeFrame({ key, epoch: 1, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter: 12, kind: LIVE_KIND_SNAPSHOT, payload: new Uint8Array([2]) });
          ca.sendBinary(liveEncode(LIVE.snapshot, { vault, sessionId: ja.sessionId, upTo: 10 }, high));
          const afterHigh = await joinLive(ca, vault, file, ja.sessionId);
          expect(afterHigh.snapshot).toBe(b64(high));
          expect(afterHigh.updates).toEqual([]);

          const jb = await joinLive(cb, vault, file);
          expect(jb.seed).toBe(false);
          expect(jb.snapshot).toBe(b64(high));
          expect(jb.updates).toEqual([]);
        } finally {
          ca.destroy();
          cb.destroy();
        }
      });

      it("L-S1-8 a stale-epoch frame is refused", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "epoch-a");
        const vault = await newVault(a.session);
        const file = "file-epoch";
        const key = await liveKey();
        const ca = await liveClient(env.token, a.session);
        try {
          const ja = await joinLive(ca, vault, file);
          const stale = await makeFrame({ key, epoch: 2, account: env.accountId, device: a.deviceId, vault, file, session: ja.sessionId, counter: 0, kind: LIVE_KIND_Y_UPDATE });
          ca.sendBinary(liveEncode(LIVE.update, { vault, sessionId: ja.sessionId }, stale));
          await expectError(ca, 409, "stale_epoch");
        } finally {
          ca.destroy();
        }
      });

      it("L-S1-9 a revoked device's socket closes 4401 and leaves its sessions", async () => {
        const a = await openDeviceAs(env.baseUrl, env.token, env.accountId, "revoke-a");
        const b = await openDeviceAs(env.baseUrl, env.token, env.accountId, "revoke-b");
        const vault = await newVault(a.session);
        const file = "file-revoke";
        const ca = await liveClient(env.token, a.session);
        const cb = await liveClient(env.token, b.session);
        try {
          const ja = await joinLive(ca, vault, file);
          await joinLive(cb, vault, file);
          void ja;

          const revoked = await call(env.baseUrl, `/api/devices/${b.deviceId}`, {
            method: "DELETE",
            token: env.token,
            session: b.session,
          });
          expect(revoked.status).toBe(200);
          expect(await cb.waitClose()).toBe(4401);
          const left = await ca.waitBinary((bytes) => {
            const message = liveDecode(bytes);
            return message.type === LIVE.peer && message.header.event === "left";
          });
          expect(liveDecode(left).header.device).toBe(b.deviceId);
        } finally {
          ca.destroy();
          cb.destroy();
        }
      });
      it("L-S1-10 removing a shared member (M1's 4403) ends its live session", async () => {
        const owner = await ownerDevice(env);
        const vault = await newVault(owner.session);
        const invited = await call(env.baseUrl, `/api/vaults/${vault}/invites`, {
          method: "POST",
          token: env.token,
          session: owner.session,
          json: { accountId: env.secondAccount.accountId, role: "edit" },
        });
        expect(invited.status).toBe(201);
        const member = await openDeviceAs(env.baseUrl, env.secondAccount.token, env.secondAccount.accountId, "live-member");
        await call(env.baseUrl, `/api/invites/${invited.body!.inviteId as string}/accept`, {
          method: "POST",
          token: env.secondAccount.token,
          session: member.session,
        });
        const file = "file-remove";
        const co = await liveClient(env.token, owner.session);
        const cm = await liveClient(env.secondAccount.token, member.session);
        try {
          const jo = await joinLive(co, vault, file);
          await joinLive(cm, vault, file);

          const removed = await call(env.baseUrl, `/api/vaults/${vault}/members/${env.secondAccount.accountId}`, {
            method: "DELETE",
            token: env.token,
            session: owner.session,
          });
          expect(removed.status).toBe(200);
          expect(await cm.waitClose()).toBe(4403);
          const left = await co.waitBinary((bytes) => {
            const message = liveDecode(bytes);
            return message.type === LIVE.peer && message.header.event === "left";
          });
          expect(liveDecode(left).header).toMatchObject({ sessionId: jo.sessionId, device: member.deviceId });
        } finally {
          co.destroy();
          cm.destroy();
        }
      });
    });
  });
}
