import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportAccountPublicKey,
  generateAccountKeyPair,
  generateVaultKeyBytes,
  unwrapVaultKey,
  wrapVaultKey,
  type AccountKeyPair,
} from "@gumply/sync-crypto";
import {
  previewLink,
  VaultSync,
  createHttpRemote,
  type Remote,
} from "@gumply/sync-engine";
import { startTestSyncServer, type TestSyncServer } from "../../../../packages/sync-test-server/src/index.js";
import { VaultStore } from "../../../server/src/vault-store.js";
import { ShareController } from "../../src/sync/share.js";
import type { SyncKeysStore } from "../../src/sync/keys-store.js";

const TOKEN_A = "token-a";
const TOKEN_B = "token-b";
const ACCOUNT_A = "account-a";
const ACCOUNT_B = "account-b";
const TOKEN_C = "token-c";
const ACCOUNT_C = "account-c";
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

interface Keys {
  store: SyncKeysStore;
  map: Map<number, Uint8Array>;
}

function keysStore(): Keys {
  const map = new Map<number, Uint8Array>();
  const store = {
    vaultKeysFor: async () => new Map(map),
    setVaultKey: async (_vault: string, epoch: number, key: Uint8Array) => {
      map.set(epoch, key);
    },
  } as unknown as SyncKeysStore;
  return { store, map };
}

function remoteFor(server: TestSyncServer, token: string, deviceId: string): Remote {
  return createHttpRemote({
    baseUrl: () => server.baseUrl,
    getAccessToken: async () => token,
    getDeviceSession: async () => deviceId,
  });
}

let server: TestSyncServer | null = null;
let dir = "";

afterEach(async () => {
  await server?.close();
  server = null;
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

interface World {
  dir: string;
  vaultId: string;
  vaultKey: Uint8Array;
  pairA: AccountKeyPair;
  pairB: AccountKeyPair;
  pairC: AccountKeyPair;
  pubA: Uint8Array;
  pubB: Uint8Array;
  pubC: Uint8Array;
  keysA: Keys;
  keysB: Keys;
  keysC: Keys;
  remoteA: Remote;
  remoteB: Remote;
  remoteC: Remote;
  controllerA: ShareController;
  controllerB: ShareController;
  controllerC: ShareController;
  rootA: string;
  rootB: string;
  storeA: VaultStore;
}

const author = (account: string, device: string, deviceName: string) => ({ account, device, deviceName });

async function world(): Promise<World> {
  dir = await mkdtemp(join(tmpdir(), "gumply-share-"));
  const deviceA = "device-a";
  const deviceB = "device-b";
  server = await startTestSyncServer({
    accountId: ACCOUNT_A,
    auth: {
      verify: async (token) => {
        if (token === TOKEN_A || token === TOKEN_B || token === TOKEN_C) return { subject: token };
        throw new Error("bad token");
      },
      resolveAccount: async (identity) => {
        const subject = (identity as { subject: string }).subject;
        return { id: subject === TOKEN_A ? ACCOUNT_A : subject === TOKEN_C ? ACCOUNT_C : ACCOUNT_B };
      },
      isAllowlisted: async () => true,
    },
    deviceSession: (req) => {
      const value = req.headers["x-gumply-device-session"];
      return typeof value === "string" ? value : null;
    },
  });
  server.createAccount(ACCOUNT_B);
  server.createAccount(ACCOUNT_C);
  const pairA = await generateAccountKeyPair();
  const pairB = await generateAccountKeyPair();
  const pairC = await generateAccountKeyPair();
  const pubA = await exportAccountPublicKey(pairA);
  const pubB = await exportAccountPublicKey(pairB);
  const pubC = await exportAccountPublicKey(pairC);
  const devA = server.registerDevice(ACCOUNT_A, { name: "A", publicKey: pubA, established: true });
  const devB = server.registerDevice(ACCOUNT_B, { name: "B", publicKey: pubB, established: true });
  const devC = server.registerDevice(ACCOUNT_C, { name: "C", publicKey: pubC, established: true });
  server.putAccountPublic(ACCOUNT_A, pubA);
  server.putAccountPublic(ACCOUNT_B, pubB);
  server.putAccountPublic(ACCOUNT_C, pubC);
  server.setAccountEmail(ACCOUNT_A, "a@example.test");
  server.setAccountEmail(ACCOUNT_B, "b@example.test");
  server.setAccountEmail(ACCOUNT_C, "c@example.test");
  void deviceA;
  void deviceB;
  const vaultId = server.createVault(ACCOUNT_A);
  const vaultKey = generateVaultKeyBytes();
  const keysA = keysStore();
  keysA.map.set(1, vaultKey);
  const keysB = keysStore();
  const keysC = keysStore();
  const remoteA = remoteFor(server, TOKEN_A, devA);
  const remoteB = remoteFor(server, TOKEN_B, devB);
  const remoteC = remoteFor(server, TOKEN_C, devC);
  const rootA = join(dir, "A", "vault");
  const rootB = join(dir, "B", "vault");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(rootA, { recursive: true });
  await mkdir(rootB, { recursive: true });
  const storeA = new VaultStore(rootA);
  await storeA.init();
  const controllerA = new ShareController({ keys: keysA.store, account: pairA, accountId: ACCOUNT_A, remote: () => remoteA, syncDir: join(dir, "A", "appdata") });
  const controllerB = new ShareController({ keys: keysB.store, account: pairB, accountId: ACCOUNT_B, remote: () => remoteB, syncDir: join(dir, "B", "appdata") });
  const controllerC = new ShareController({ keys: keysC.store, account: pairC, accountId: ACCOUNT_C, remote: () => remoteC, syncDir: join(dir, "C", "appdata") });
  return { dir, vaultId, vaultKey, pairA, pairB, pairC, pubA, pubB, pubC, keysA, keysB, keysC, remoteA, remoteB, remoteC, controllerA, controllerB, controllerC, rootA, rootB, storeA };
}

async function uploadFromA(w: World): Promise<void> {
  await writeFile(join(w.rootA, "Plan.md"), "shared page\n");
  const sync = new VaultSync({
    root: w.rootA,
    bindingDir: join(w.dir, "A", "appdata"),
    vaultId: w.vaultId,
    remote: w.remoteA,
    store: w.storeA,
    vaultKey: w.vaultKey,
    keysByEpoch: new Map([[1, w.vaultKey]]),
    epoch: 1,
    author: author(ACCOUNT_A, "device-a", "A"),
  });
  await sync.run();
}

async function inviteAndAccept(w: World): Promise<{ inviteId: string; accepted: { vaultId: string; role: "edit" | "read" } }> {
  const lookup = await w.controllerA.lookup("b@example.test");
  const { inviteId } = await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
  const listed = await w.controllerB.list();
  const accepted = await w.controllerB.accept(inviteId, { codeConfirmed: true, qr: listed[0]!.code.qr });
  return { inviteId, accepted };
}

describe("H1 sharing in the main process", () => {
  it("H1-1 owner invites, invitee accepts and links an empty folder; both sides match", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const { accepted } = await inviteAndAccept(w);
    expect(accepted).toEqual({ vaultId: w.vaultId, role: "edit" });

    const storeB = new VaultStore(w.rootB);
    await storeB.init();
    const vaultKeyB = w.keysB.map.get(1)!;
    const link = await previewLink({
      syncDir: join(w.dir, "B", "appdata"),
      root: w.rootB,
      bindingId: "binding-b",
      remote: w.remoteB,
      store: storeB,
      vaultId: w.vaultId,
      accountId: ACCOUNT_B,
      vaultKey: vaultKeyB,
      keysByEpoch: new Map([[1, vaultKeyB]]),
      epoch: 1,
      author: author(ACCOUNT_B, "device-b", "B"),
      env: {},
    });
    await link.execute();
    await new VaultSync({
      root: w.rootB,
      bindingDir: join(w.dir, "B", "appdata"),
      vaultId: w.vaultId,
      remote: w.remoteB,
      store: storeB,
      vaultKey: vaultKeyB,
      keysByEpoch: new Map([[1, vaultKeyB]]),
      epoch: 1,
      author: author(ACCOUNT_B, "device-b", "B"),
    }).run();
    expect(await readFile(join(w.rootB, "Plan.md"), "utf8")).toBe("shared page\n");
  });

  it("H1-2 the wrapping B used came from A, and after accepting B's own wrapping is self-sent", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    const { inviteId } = await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });

    const before = (await w.remoteB.getWrapping!(w.vaultId, 1))!;
    expect(Buffer.compare(Buffer.from(before.slice(1, 33)), Buffer.from(w.pubA))).toBe(0);

    const listed = await w.controllerB.list();
    await w.controllerB.accept(inviteId, { codeConfirmed: true, qr: listed[0]!.code.qr });
    const after = (await w.remoteB.getWrapping!(w.vaultId, 1))!;
    expect(Buffer.compare(Buffer.from(after.slice(1, 33)), Buffer.from(w.pubB))).toBe(0);
  });

  it("H1-3 accepting without confirming the code is refused and stores nothing", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    const { inviteId } = await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
    const listed = await w.controllerB.list();
    await expect(w.controllerB.accept(inviteId, { codeConfirmed: false, qr: listed[0]!.code.qr })).rejects.toMatchObject({ code: "member_code_required" });
    expect(w.keysB.map.size).toBe(0);
    expect(await w.remoteB.listVaults!()).toEqual([]);
  });

  it("H1-4 a swapped inviter key changes the words, and the wrapping is refused", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    const invites = await (async () => {
      await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
      return w.controllerB.list();
    })();
    expect(invites[0]!.code.words).toEqual(lookup.code.words);

    // The server now serves a different key for A; B's words change and the
    // wrapping (still sent by the real A) is refused.
    const fake = await generateAccountKeyPair();
    server!.putAccountPublic(ACCOUNT_A, await exportAccountPublicKey(fake));
    const swapped = await w.controllerB.list();
    expect(swapped[0]!.code.words).not.toEqual(lookup.code.words);
    await expect(w.controllerB.accept(swapped[0]!.id, { codeConfirmed: true, qr: swapped[0]!.code.qr })).rejects.toMatchObject({ code: "member_key_mismatch" });
    expect(w.keysB.map.size).toBe(0);
  });

  it("H1-4b a server that swaps the key and wrappings at accept is refused", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
    // B lists first: the real inviter key and words are confirmed here.
    const listed = await w.controllerB.list();
    expect(listed[0]!.code.words).toEqual(lookup.code.words);

    // Now the server serves its own key and a wrapping it made, around its key.
    const attacker = await generateAccountKeyPair();
    const attackerPub = await exportAccountPublicKey(attacker);
    server!.putAccountPublic(ACCOUNT_A, attackerPub);
    const crafted = await wrapVaultKey({
      vaultKey: generateVaultKeyBytes(),
      sender: attacker,
      recipientPublicKey: w.pubB,
      vaultId: w.vaultId,
      epoch: 1,
    });
    await w.remoteA.putMemberWrapping!(w.vaultId, 1, ACCOUNT_B, crafted);

    await expect(w.controllerB.accept(listed[0]!.id, { codeConfirmed: true, qr: listed[0]!.code.qr })).rejects.toMatchObject({ code: "member_key_mismatch" });
    expect(w.keysB.map.size).toBe(0);
    expect(await w.remoteB.listVaults!()).toEqual([]);
  });

  it("H1-3b the owner must confirm the lookup code before inviting", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    await expect(w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: false, qr: lookup.code.qr })).rejects.toMatchObject({ code: "member_code_required" });
    await expect(w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: "gumply-member:v1:" + "A".repeat(43) })).rejects.toMatchObject({ code: "member_key_mismatch" });
  });

  it("H1-3c a key swapped between lookup and invite is refused on the owner side", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    const fake = await generateAccountKeyPair();
    server!.putAccountPublic(ACCOUNT_B, await exportAccountPublicKey(fake));
    await expect(
      w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr }),
    ).rejects.toMatchObject({ code: "member_key_mismatch" });
    expect(await w.controllerA.members(w.vaultId)).toHaveLength(1);
  });

  it("H1-7 a wrapping failure after accept is repaired on the next list", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
    const listed = await w.controllerB.list();
    const realPut = w.remoteB.putWrapping!;
    let fail = true;
    w.remoteB.putWrapping = async (...args: Parameters<NonNullable<Remote["putWrapping"]>>) => {
      if (fail) {
        fail = false;
        throw new Error("offline");
      }
      return realPut(...args);
    };
    await expect(w.controllerB.accept(listed[0]!.id, { codeConfirmed: true, qr: listed[0]!.code.qr })).rejects.toMatchObject({ code: "wrapping_incomplete" });
    // The server still holds the owner's wrapping until the repair runs.
    const before = (await w.remoteB.getWrapping!(w.vaultId, 1))!;
    expect(Buffer.compare(Buffer.from(before.slice(1, 33)), Buffer.from(w.pubA))).toBe(0);
    // A fresh controller = the next start; list() repairs, idempotently.
    const restarted = new ShareController({
      keys: w.keysB.store,
      account: w.pairB,
      accountId: ACCOUNT_B,
      remote: () => w.remoteB,
      syncDir: join(w.dir, "B", "appdata"),
    });
    await restarted.list();
    const after = (await w.remoteB.getWrapping!(w.vaultId, 1))!;
    expect(Buffer.compare(Buffer.from(after.slice(1, 33)), Buffer.from(w.pubB))).toBe(0);
    await restarted.list();
    const again = (await w.remoteB.getWrapping!(w.vaultId, 1))!;
    expect(Buffer.compare(Buffer.from(again.slice(1, 33)), Buffer.from(w.pubB))).toBe(0);
    const pending = await readFile(join(w.dir, "B", "appdata", "pending-share.json"), "utf8").catch(() => "[]");
    expect(JSON.parse(pending)).toEqual([]);
    const key = await unwrapVaultKey({ wrapped: again, recipient: w.pairB, trustedSenderPublicKey: w.pubB, vaultId: w.vaultId, epoch: 1 });
    expect(Buffer.from(key).equals(Buffer.from(w.vaultKey))).toBe(true);
  });

  it("H1-7b a failure storing keys before accept leaves no active unrepaired member", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    // Two epochs, so the injectable failure lands on the second key store.
    w.keysA.map.set(2, generateVaultKeyBytes());
    const lookup = await w.controllerA.lookup("b@example.test");
    await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
    const listed = await w.controllerB.list();
    const realSet = w.keysB.store.setVaultKey;
    w.keysB.store.setVaultKey = async (vaultId: string, epoch: number, key: Uint8Array) => {
      if (epoch === 2) throw new Error("disk full");
      return realSet(vaultId, epoch, key);
    };
    await expect(w.controllerB.accept(listed[0]!.id, { codeConfirmed: true, qr: listed[0]!.code.qr })).rejects.toThrow(/disk full/);
    // Keys are stored before accept, so a crash here never leaves an active,
    // unrepaired member: the accept did not happen.
    expect(await w.remoteB.listVaults!()).toEqual([]);
    const restarted = new ShareController({ keys: w.keysB.store, account: w.pairB, accountId: ACCOUNT_B, remote: () => w.remoteB, syncDir: join(w.dir, "B", "appdata") });
    await restarted.repairPending();
    expect(await w.remoteB.listVaults!()).toEqual([]);
  });

  it("H1-5r a read member accepts and its second device unwraps under self-trust", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "read", codeConfirmed: true, qr: lookup.code.qr });
    const listed = await w.controllerB.list();
    const accepted = await w.controllerB.accept(listed[0]!.id, { codeConfirmed: true, qr: listed[0]!.code.qr });
    expect(accepted.role).toBe("read");
    const wrapped = (await w.remoteB.getWrapping!(w.vaultId, 1))!;
    expect(Buffer.compare(Buffer.from(wrapped.slice(1, 33)), Buffer.from(w.pubB))).toBe(0);
    const key = await unwrapVaultKey({ wrapped, recipient: w.pairB, trustedSenderPublicKey: w.pubB, vaultId: w.vaultId, epoch: 1 });
    expect(Buffer.from(key).equals(Buffer.from(w.vaultKey))).toBe(true);
  });

  it("H1-7b-killed death after acceptInvite is repaired on the next start", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
    const listed = await w.controllerB.list();
    const realAccept = w.remoteB.acceptInvite!;
    w.remoteB.acceptInvite = async (...args: Parameters<NonNullable<Remote["acceptInvite"]>>) => {
      await realAccept(...args);
      throw new Error("killed");
    };
    await expect(w.controllerB.accept(listed[0]!.id, { codeConfirmed: true, qr: listed[0]!.code.qr })).rejects.toMatchObject({ code: "accept_unconfirmed" });
    const before = (await w.remoteB.getWrapping!(w.vaultId, 1))!;
    expect(Buffer.compare(Buffer.from(before.slice(1, 33)), Buffer.from(w.pubA))).toBe(0);
    const restarted = new ShareController({ keys: w.keysB.store, account: w.pairB, accountId: ACCOUNT_B, remote: () => w.remoteB, syncDir: join(w.dir, "B", "appdata") });
    await restarted.list();
    const after = (await w.remoteB.getWrapping!(w.vaultId, 1))!;
    expect(Buffer.compare(Buffer.from(after.slice(1, 33)), Buffer.from(w.pubB))).toBe(0);
    const key = await unwrapVaultKey({ wrapped: after, recipient: w.pairB, trustedSenderPublicKey: w.pubB, vaultId: w.vaultId, epoch: 1 });
    expect(Buffer.from(key).equals(Buffer.from(w.vaultKey))).toBe(true);
  });

  it("H1-8 a revoked invite drops the pending row on repair", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    const { inviteId } = await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
    const listed = await w.controllerB.list();
    const realAccept = w.remoteB.acceptInvite!;
    w.remoteB.acceptInvite = async () => { throw new Error("offline"); };
    await expect(w.controllerB.accept(listed[0]!.id, { codeConfirmed: true, qr: listed[0]!.code.qr })).rejects.toMatchObject({ code: "accept_unconfirmed" });
    w.remoteB.acceptInvite = realAccept;
    await w.controllerA.revoke(w.vaultId, inviteId);
    const restarted = new ShareController({ keys: w.keysB.store, account: w.pairB, accountId: ACCOUNT_B, remote: () => w.remoteB, syncDir: join(w.dir, "B", "appdata") });
    await restarted.repairPending();
    const pending = await readFile(join(w.dir, "B", "appdata", "pending-share.json"), "utf8").catch(() => "[]");
    expect(JSON.parse(pending)).toEqual([]);
  });

  it("H1-5 a second device of the invitee needs no member-code step", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    await inviteAndAccept(w);
    expect(await w.remoteB.listVaults!()).toContain(w.vaultId);
    // Phase 2 self-trust: the wrapping's sender is B, so B's own key unwraps it.
    const wrapped = (await w.remoteB.getWrapping!(w.vaultId, 1))!;
    const key = await unwrapVaultKey({
      wrapped,
      recipient: w.pairB,
      trustedSenderPublicKey: w.pubB,
      vaultId: w.vaultId,
      epoch: 1,
    });
    expect(Buffer.from(key).equals(Buffer.from(w.vaultKey))).toBe(true);
  });

  it("H1-6 the share results carry no key or wrapping bytes", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
    const invites = await w.controllerB.list();
    const members = await w.controllerA.members(w.vaultId);
    const serialised = JSON.stringify({ lookup, invites, members });
    expect(serialised).not.toContain(b64(w.vaultKey));
    expect(serialised).not.toContain(b64(w.pubB));
    expect(serialised).not.toMatch(/wrapping|privateKey|accountPrivate/i);
  });
});

describe("R1: rotation on removal", () => {
  it("R1-a the owner rotates to e+1 after removing a member", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    await inviteAndAccept(w);
    expect((await w.remoteA.getVaultInfo!(w.vaultId))?.keyEpoch).toBe(1);
    await w.controllerA.remove(w.vaultId, ACCOUNT_B);
    const info = await w.remoteA.getVaultInfo!(w.vaultId);
    expect(info?.keyEpoch).toBe(2);
    expect((await w.keysA.store.vaultKeysFor(w.vaultId)).has(2)).toBe(true);
  });
});

describe("R1: rotation details", () => {
  it("R1-1/R1-2 the removed device keeps only old keys; old epochs stay readable; a second rotate is refused", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    await inviteAndAccept(w);
    await w.controllerA.remove(w.vaultId, ACCOUNT_B);
    const aKeys = await w.keysA.store.vaultKeysFor(w.vaultId);
    expect(aKeys.has(1)).toBe(true);
    expect(aKeys.has(2)).toBe(true);
    // B was removed and gets no new wrapping.
    expect(await w.remoteB.getWrapping!(w.vaultId, 2)).toBeNull();
    // R1-1: an object written under epoch 2 does not decrypt with the old key.
    const { encryptBlob, openBlob, computeBlobId } = await import("@gumply/sync-crypto");
    const epoch2 = aKeys.get(2)!;
    const plaintext = new TextEncoder().encode("after removal");
    const blobId = await computeBlobId(epoch2, w.vaultId, plaintext);
    const container = await encryptBlob({ vaultKey: epoch2, epoch: 2, vaultId: w.vaultId, blobId, plaintext });
    await expect(openBlob({ keysByEpoch: new Map([[1, aKeys.get(1)!]]), epoch: 1, vaultId: w.vaultId, blobId, container })).rejects.toThrow();
    // R1-2: an object written before the rotation still opens with epoch 1.
    const oldId = await computeBlobId(aKeys.get(1)!, w.vaultId, plaintext);
    const oldContainer = await encryptBlob({ vaultKey: aKeys.get(1)!, epoch: 1, vaultId: w.vaultId, blobId: oldId, plaintext });
    await expect(openBlob({ keysByEpoch: new Map([[1, aKeys.get(1)!]]), epoch: 1, vaultId: w.vaultId, blobId: oldId, container: oldContainer })).resolves.toEqual(plaintext);
    // A second owner device still on epoch 1 gets epoch_conflict, not a second rotation.
    await expect(w.remoteA.rotateMemberKeys!(w.vaultId, 1, [])).rejects.toMatchObject({ status: 409 });
    expect((await w.remoteA.getVaultInfo!(w.vaultId))?.keyEpoch).toBe(2);
  });
});

describe("R1: late joiners", () => {
  it("R1-2 a device joining after the rotation downloads a pre-rotation blob", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    await inviteAndAccept(w);
    await w.controllerA.remove(w.vaultId, ACCOUNT_B);
    const lookup = await w.controllerA.lookup("c@example.test");
    const { inviteId } = await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_C, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
    void inviteId;
    const listed = await w.controllerC.list();
    await w.controllerC.accept(listed[0]!.id, { codeConfirmed: true, qr: listed[0]!.code.qr });
    const keysByEpoch = await w.keysC.store.vaultKeysFor(w.vaultId);
    expect(keysByEpoch.has(1)).toBe(true);
    expect(keysByEpoch.has(2)).toBe(true);
    const rootC = join(w.dir, "C", "vault");
    await mkdir(rootC, { recursive: true });
    const storeC = new VaultStore(rootC);
    await storeC.init();
    const epoch = Math.max(...keysByEpoch.keys());
    const link = await previewLink({
      syncDir: join(w.dir, "C", "appdata"),
      root: rootC,
      bindingId: "binding-c",
      remote: w.remoteC,
      store: storeC,
      vaultId: w.vaultId,
      accountId: ACCOUNT_C,
      vaultKey: keysByEpoch.get(epoch)!,
      keysByEpoch,
      epoch,
      author: author(ACCOUNT_C, "device-c", "C"),
      env: {},
    });
    await link.execute();
    await new VaultSync({
      root: rootC,
      bindingDir: join(w.dir, "C", "appdata"),
      vaultId: w.vaultId,
      remote: w.remoteC,
      store: storeC,
      vaultKey: keysByEpoch.get(epoch)!,
      keysByEpoch,
      epoch,
      author: author(ACCOUNT_C, "device-c", "C"),
    }).run();
    expect(await readFile(join(rootC, "Plan.md"), "utf8")).toBe("shared page\n");

    // R1-1: A's engine writes a new page under e+1; C receives it.
    const aKeys = await w.keysA.store.vaultKeysFor(w.vaultId);
    const aEpoch = Math.max(...aKeys.keys());
    expect(aEpoch).toBe(2);
    await writeFile(join(w.rootA, "Plan2.md"), "after rotation\n");
    await new VaultSync({
      root: w.rootA,
      bindingDir: join(w.dir, "A", "appdata"),
      vaultId: w.vaultId,
      remote: w.remoteA,
      store: w.storeA,
      vaultKey: aKeys.get(aEpoch)!,
      keysByEpoch: aKeys,
      epoch: aEpoch,
      author: author(ACCOUNT_A, "device-a", "A"),
    }).run();
    await new VaultSync({
      root: rootC,
      bindingDir: join(w.dir, "C", "appdata"),
      vaultId: w.vaultId,
      remote: w.remoteC,
      store: storeC,
      vaultKey: keysByEpoch.get(epoch)!,
      keysByEpoch,
      epoch,
      author: author(ACCOUNT_C, "device-c", "C"),
    }).run();
    expect(await readFile(join(rootC, "Plan2.md"), "utf8")).toBe("after rotation\n");
  });
});

describe("H2-4: pending rows and revoke", () => {
  it("members.list carries inviteId; remove is use_revoke; revoke removes the invite", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    const lookup = await w.controllerA.lookup("b@example.test");
    const { inviteId } = await w.controllerA.invite({ vaultId: w.vaultId, accountId: ACCOUNT_B, role: "edit", codeConfirmed: true, qr: lookup.code.qr });
    const members = await w.controllerA.members(w.vaultId);
    const pending = members.find((row) => row.accountId === ACCOUNT_B);
    expect(pending).toMatchObject({ state: "pending", inviteId });
    await expect(w.controllerA.remove(w.vaultId, ACCOUNT_B)).rejects.toMatchObject({ code: "use_revoke" });
    await w.controllerA.revoke(w.vaultId, inviteId);
    const after = await w.controllerA.members(w.vaultId);
    expect(after.some((row) => row.accountId === ACCOUNT_B)).toBe(false);
    expect(await w.controllerB.list()).toEqual([]);
  });
});

describe("R1: verified keys and retry", () => {
  it("R1-V refuses the rotation when a remaining member's key is not verified", async () => {
    const { generateAccountKeyPair, generateVaultKeyBytes } = await import("@gumply/sync-crypto");
    const dir = await mkdtemp(join(tmpdir(), "gumply-r1v-"));
    const account = await generateAccountKeyPair();
    const map = new Map<number, Uint8Array>([[1, generateVaultKeyBytes()]]);
    let rotations = 0;
    const logs: string[] = [];
    let members = [
      { accountId: "self", role: "owner" as const, state: "active" as const },
      { accountId: "other", role: "edit" as const, state: "active" as const, email: "o@example.test" },
      { accountId: "third", role: "edit" as const, state: "active" as const, email: "t@example.test" },
    ];
    const remote = {
      getVaultInfo: async () => ({ id: "v", keyEpoch: 1, role: "owner" as const }),
      listMembers: async () => members,
      removeMember: async (_v: string, account: string) => { members = members.filter((row) => row.accountId !== account); },
      rotateMemberKeys: async () => { rotations += 1; return { keyEpoch: 2 }; },
    };
    try {
      const controller = new ShareController({
        keys: { vaultKeysFor: async () => new Map(map), setVaultKey: async (_v: string, e: number, k: Uint8Array) => { map.set(e, k); } } as never,
        account,
        accountId: "self",
        remote: () => remote as never,
        syncDir: dir,
        log: (code: string) => logs.push(code),
      });
      await controller.remove("v", "other");
      expect(rotations).toBe(0);
      const pending = JSON.parse(await readFile(join(dir, "pending-rotation.json"), "utf8")) as unknown[];
      expect(pending).toHaveLength(1);
      expect(logs.some((line) => line.startsWith("rotation_failed:member_key_unverified"))).toBe(true);
      const rows = await controller.members("v");
      expect(rows[0]?.rotationPending).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("R1-M a failed info read refuses the removal before any request", async () => {
    const { generateAccountKeyPair } = await import("@gumply/sync-crypto");
    const account = await generateAccountKeyPair();
    let removed = 0;
    const dir = await mkdtemp(join(tmpdir(), "gumply-r1m-"));
    try {
      const controller = new ShareController({
        keys: { vaultKeysFor: async () => new Map(), setVaultKey: async () => undefined } as never,
        account,
        accountId: "self",
        remote: () => ({
          getVaultInfo: async () => null,
          listMembers: async () => [
            { accountId: "self", role: "owner" as const, state: "active" as const },
            { accountId: "other", role: "edit" as const, state: "active" as const },
          ],
          removeMember: async () => { removed += 1; },
        }) as never,
        syncDir: dir,
      });
      await expect(controller.remove("v", "other")).rejects.toMatchObject({ code: "vault_info_unavailable" });
      expect(removed).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("R1-R a rotation that fails once is retried exactly once", { timeout: 60_000 }, async () => {
    const w = await world();
    await uploadFromA(w);
    await inviteAndAccept(w);
    const real = w.remoteA.rotateMemberKeys!.bind(w.remoteA);
    let fail = true;
    let calls = 0;
    w.remoteA.rotateMemberKeys = async (...args: Parameters<NonNullable<Remote["rotateMemberKeys"]>>) => {
      calls += 1;
      if (fail) { fail = false; throw new Error("offline"); }
      return real(...args);
    };
    await w.controllerA.remove(w.vaultId, ACCOUNT_B); // resolves despite the failed rotation
    expect((await w.remoteA.getVaultInfo!(w.vaultId))?.keyEpoch).toBe(1);
    // A fresh controller = the next start; its start retry rotates the row.
    const restarted = new ShareController({
      keys: w.keysA.store,
      account: w.pairA,
      accountId: ACCOUNT_A,
      remote: () => w.remoteA,
      syncDir: join(w.dir, "A", "appdata"),
    });
    await restarted.retryPendingRotations();
    expect((await w.remoteA.getVaultInfo!(w.vaultId))?.keyEpoch).toBe(2);
    await restarted.retryPendingRotations(); // nothing more to rotate
    expect(calls).toBe(2);
    const pending = await readFile(join(w.dir, "A", "appdata", "pending-rotation.json"), "utf8").catch(() => "[]");
    expect(JSON.parse(pending)).toEqual([]);
  });
});

describe("R1: two owner devices", () => {
  it("R1-4 two pending controllers bump the epoch once", async () => {
    const { generateAccountKeyPair, generateVaultKeyBytes } = await import("@gumply/sync-crypto");
    const account = await generateAccountKeyPair();
    const state = { epoch: 1, rotations: 0 };
    const fakeRemote = () => ({
      getVaultInfo: async () => ({ id: "v", keyEpoch: state.epoch, role: "owner" as const }),
      listMembers: async () => [{ accountId: "self", role: "owner" as const, state: "active" as const }],
      rotateMemberKeys: async (_v: string, from: number) => {
        if (from !== state.epoch) throw Object.assign(new Error("epoch_conflict"), { status: 409, code: "epoch_conflict" });
        state.epoch = from + 1;
        state.rotations += 1;
        return { keyEpoch: state.epoch };
      },
    });
    const dirs = await Promise.all([mkdtemp(join(tmpdir(), "gumply-r14a-")), mkdtemp(join(tmpdir(), "gumply-r14b-"))]);
    try {
      for (const dir of dirs) await writeFile(join(dir, "pending-rotation.json"), JSON.stringify([{ vaultId: "v", rotateFrom: 1 }]));
      const keys = () => {
        const map = new Map<number, Uint8Array>([[1, generateVaultKeyBytes()]]);
        return { vaultKeysFor: async () => new Map(map), setVaultKey: async (_v: string, e: number, k: Uint8Array) => { map.set(e, k); } };
      };
      const left = new ShareController({ keys: keys() as never, account, accountId: "self", remote: () => fakeRemote() as never, syncDir: dirs[0]! });
      const right = new ShareController({ keys: keys() as never, account, accountId: "self", remote: () => fakeRemote() as never, syncDir: dirs[1]! });
      await Promise.all([left.retryPendingRotations(), right.retryPendingRotations()]);
      expect(state.epoch).toBe(2);
      expect(state.rotations).toBe(1);
    } finally {
      await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    }
  });
});

describe("A1: members() tells the host the names cache changed", () => {
  const rows = [{ accountId: "a", role: "owner" as const, state: "active" as const, email: "a@example.test" }];

  it("calls onMemberNames after the cache write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-a1-share-"));
    try {
      const calls: string[] = [];
      const controller = new ShareController({
        keys: { vaultKeysFor: async () => new Map(), setVaultKey: async () => undefined, deleteVaultKeys: async () => undefined } as never,
        account: await generateAccountKeyPair(),
        accountId: "a",
        remote: () => ({ listMembers: async () => rows }) as never,
        syncDir: dir,
        onMemberNames: (vaultId) => calls.push(vaultId),
      });
      await expect(controller.members("v")).resolves.toHaveLength(1);
      expect(calls).toEqual(["v"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not call it when the cache write fails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gumply-a1-share-"));
    try {
      // A file where the cache directory must be makes the write fail.
      await writeFile(join(dir, "member-names"), "not a directory");
      const calls: string[] = [];
      const controller = new ShareController({
        keys: { vaultKeysFor: async () => new Map(), setVaultKey: async () => undefined, deleteVaultKeys: async () => undefined } as never,
        account: await generateAccountKeyPair(),
        accountId: "a",
        remote: () => ({ listMembers: async () => rows }) as never,
        syncDir: dir,
        onMemberNames: (vaultId) => calls.push(vaultId),
      });
      await expect(controller.members("v")).resolves.toHaveLength(1);
      expect(calls).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
