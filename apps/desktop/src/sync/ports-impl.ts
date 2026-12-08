/**
 * C3's implementations of the C5 link ports: one key layer (SyncSetup /
 * SyncKeysStore) and one API client. Link handlers stay in link-handlers.ts.
 */
import { fromBase64, toBase64 } from "@gumply/sync-crypto";
import type { LinkView } from "./device-link.js";
import type { SyncApi, SyncKeyStore, SyncKeys, SyncLinkPorts } from "./ports.js";
import type { SyncSetup } from "./setup.js";

export function createSyncPorts(setup: SyncSetup): SyncLinkPorts {
  const keys: SyncKeyStore = {
    async get(): Promise<SyncKeys> {
      const material = await setup.keys.load();
      if (!material) {
        return {
          accountId: null,
          deviceId: null,
          accountPublicKey: null,
          accountPrivateKeyPkcs8: null,
          established: false,
        };
      }
      return {
        accountId: material.accountId || null,
        deviceId: material.deviceId || null,
        accountPublicKey: material.accountPublicKey ? fromBase64(material.accountPublicKey) : null,
        accountPrivateKeyPkcs8: material.accountPrivatePkcs8 ? fromBase64(material.accountPrivatePkcs8) : null,
        established: material.setupConfirmed,
      };
    },

    storeLinkedKeys: (privateKeyPkcs8) => setup.storeLinkedKeys(privateKeyPkcs8),
    ensureDevice: () => setup.ensureDeviceForAccount().then(() => undefined),
  };

  const api: SyncApi = {
    async getAccountPublicKey() {
      const result = await setup.client.getAccountPublic();
      return result.publicKey ? fromBase64(result.publicKey) : null;
    },
    async deviceName(deviceId) {
      const { devices } = await setup.client.listDevices();
      return devices.find((device) => device.id === deviceId)?.name ?? null;
    },
    startLink: (pkN) => setup.client.startLink(pkN),
    getLink: (rid) => setup.client.getLink(rid) as Promise<LinkView>,
    commitLink: (rid, pkE, commitment) => setup.client.commitLink(rid, pkE, commitment).then(() => undefined),
    nonceLink: (rid, nN) => setup.client.nonceLink(rid, nN).then(() => undefined),
    revealLink: (rid, nE) => setup.client.revealLink(rid, nE).then(() => undefined),
    payloadLink: (rid, ct) => setup.client.payloadLink(rid, ct).then(() => undefined),
    doneLink: (rid) => setup.client.doneLink(rid).then(() => undefined),
    cancelLink: (rid, reason) => setup.client.cancelLink(rid, reason).then(() => undefined),
    establishChallenge: (deviceId) => setup.client.establishChallenge(deviceId),
    async establishProof(deviceId, challengeId, response) {
      await setup.client.establishProof(deviceId, challengeId, toBase64(response));
    },
  };

  return { keys, api };
}
