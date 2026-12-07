/**
 * Both link state machines against the real `createLinksRepository` on PGlite,
 * with the real device-link crypto. This is the test that would catch the
 * commit/reveal order and the N-device-id binding.
 */
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exportAccountPrivateKey,
  exportAccountPublicKey,
  generateAccountKeyPair,
} from "@gumply/sync-crypto";
import { createLinksRepository } from "../../../sync-api/src/links.js";
import { migrate } from "../../../sync-api/src/migrate.js";
import { asSqlDatabase } from "../../../sync-api/test/support/pglite.js";
import {
  runExistingDeviceLink,
  runNewDeviceLink,
  type LinkTransport,
  type LinkView,
} from "../../src/sync/device-link.js";

const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const fromB64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

let raw: PGlite;
let db: ReturnType<typeof asSqlDatabase>;
let accountId: string;
let nId: string;
let eId: string;

beforeAll(async () => {
  raw = new PGlite();
  db = asSqlDatabase(raw);
  await migrate(db);
  const account = await db.query<{ id: string }>(
    "insert into accounts (oidc_issuer, oidc_subject) values ('https://issuer.test', 'ada') returning id",
  );
  accountId = account.rows[0]!.id;
  const n = await db.query<{ id: string }>(
    "insert into devices (account_id, name, public_key) values ($1, 'new', $2) returning id",
    [accountId, Buffer.alloc(32, 1)],
  );
  nId = n.rows[0]!.id;
  const e = await db.query<{ id: string }>(
    "insert into devices (account_id, name, public_key) values ($1, 'existing', $2) returning id",
    [accountId, Buffer.alloc(32, 2)],
  );
  eId = e.rows[0]!.id;
  await db.query("update devices set established_at = now() where id = $1", [eId]);
});
afterAll(async () => {
  await raw?.close();
});

function transportFor(deviceId: string): LinkTransport {
  const repo = createLinksRepository({ db });
  return {
    start: (pkN) => repo.create(accountId, deviceId, fromB64(pkN)),
    view: async (rid) => (await repo.view(accountId, rid, deviceId)) as LinkView,
    commit: (rid, pkE, c) => repo.commit(accountId, rid, deviceId, fromB64(pkE), fromB64(c)),
    nonce: (rid, nN) => repo.nonce(accountId, rid, deviceId, fromB64(nN)),
    reveal: (rid, nE) => repo.reveal(accountId, rid, deviceId, fromB64(nE)),
    payload: (rid, ct) => repo.payload(accountId, rid, deviceId, fromB64(ct)),
    done: (rid) => repo.done(accountId, rid, deviceId),
    cancel: (rid, reason) => repo.cancel(accountId, rid, deviceId, reason),
  };
}

describe("link protocol: both sides against the real repository", () => {
  it("N links, E types N's code, and N's key matches the account public key", { timeout: 20_000 }, async () => {
    const accountPair = await generateAccountKeyPair();
    const accountPublic = await exportAccountPublicKey(accountPair);
    const accountPrivate = await exportAccountPrivateKey(accountPair);
    const eStates: Array<{ code?: string }> = [];
    let nRid = "";
    let prove: Uint8Array | null = null;
    let resolveRid: (rid: string) => void = () => undefined;
    const ridReady = new Promise<string>((resolve) => {
      resolveRid = resolve;
    });
    let resolveCode: (code: string) => void = () => undefined;
    const codeReady = new Promise<string>((resolve) => {
      resolveCode = resolve;
    });

    const newDevice = runNewDeviceLink({
      transport: transportFor(nId),
      accountId,
      deviceId: nId,
      accountPublicKey: accountPublic,
      proveAndWrap: async (pkcs8) => {
        prove = pkcs8;
      },
      onStarted: (rid) => {
        nRid = rid;
        resolveRid(rid);
      },
      onState: (state) => {
        if (state.phase === "code" && state.code) resolveCode(state.code);
      },
    });

    const rid = await ridReady;
    const existing = runExistingDeviceLink({
      transport: transportFor(eId),
      rid,
      accountId,
      deviceId: eId,
      newDeviceId: nId,
      accountPrivatePkcs8: accountPrivate,
      deviceName: "new",
      requestedAt: "12:00",
      approve: async () => true,
      readCode: () => codeReady,
      onState: (state) => {
        eStates.push(state);
      },
    });

    const [nResult, eResult] = await Promise.all([newDevice, existing]);
    expect(eResult).toEqual({ ok: true });
    expect(nResult).toEqual({ ok: true });
    expect(nRid).toBe(rid);
    expect(prove).not.toBeNull();
    const { accountPublicKeyFromPrivateKey } = await import("@gumply/sync-crypto");
    expect(Buffer.from(await accountPublicKeyFromPrivateKey(prove!))).toEqual(Buffer.from(accountPublic));
    // E never sees the digits; N does.
    expect(eStates.length).toBeGreaterThan(0);
    for (const state of eStates) expect("code" in state).toBe(false);
    expect(b64(accountPublic)).toHaveLength(44);
  });
});
