/**
 * Main-process link command handlers. They adapt SyncApi/SyncKeyStore to the
 * client state machines and expose only public state. No keys cross this module.
 */
import {
  computeEstablishmentProof,
  constantTimeEqual,
  accountPublicKeyFromPrivateKey,
} from "@gumply/sync-crypto";
import {
  runExistingDeviceLink,
  runNewDeviceLink,
  type DeviceLinkPublicState,
  type LinkResult,
  type LinkTransport,
  type LinkView,
} from "./device-link.js";
import type { LinkIncoming, SyncLinkPorts } from "./ports.js";

const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
const fromB64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"));

function transport(ports: SyncLinkPorts): LinkTransport {
  const { api } = ports;
  return {
    start: async (pkN) => api.startLink(fromB64(pkN)),
    view: (rid) => api.getLink(rid),
    commit: (rid, pkE, commitment) => api.commitLink(rid, fromB64(pkE), fromB64(commitment)),
    nonce: (rid, nN) => api.nonceLink(rid, fromB64(nN)),
    reveal: (rid, nE) => api.revealLink(rid, fromB64(nE)),
    payload: (rid, ct) => api.payloadLink(rid, fromB64(ct)),
    done: (rid) => api.doneLink(rid),
    cancel: (rid, reason) => api.cancelLink(rid, reason),
  };
}

export interface LinkHandlers {
  start(): Promise<LinkResult>;
  incoming(request: LinkIncoming): Promise<boolean>;
  approve(): Promise<LinkResult>;
  reject(): Promise<LinkResult>;
  typeCode(code: string): boolean;
  cancel(): Promise<LinkResult>;
  /** A terminal relay event ends the E flow (linked/cancelled/mismatch/expired). */
  terminal(outcome: string, rid?: string): void;
}

export function createLinkHandlers(options: {
  ports: SyncLinkPorts;
  onState: (state: DeviceLinkPublicState) => void;
  sleep?: (ms: number) => Promise<void>;
}): LinkHandlers {
  const { ports, onState } = options;
  let incoming: LinkIncoming | null = null;
  let resolveCode: ((code: string) => void) | null = null;
  let rejectCode: ((error: unknown) => void) | null = null;
  let cancelled = false;
  const ownRequests = new Set<string>();
  let approvalInFlight: Promise<LinkResult> | null = null;

  const readCode = () =>
    new Promise<string>((resolve, reject) => {
      resolveCode = resolve;
      rejectCode = reject;
    });
  const settleCancelled = () => {
    rejectCode?.(Object.assign(new Error("cancelled"), { linkFailure: "cancelled" }));
    resolveCode = null;
    rejectCode = null;
  };

  const approveOnce = async (request: LinkIncoming): Promise<LinkResult> => {
    // Nothing to approve with, or the request is gone (expired, the new device quit): say so, don't leave the prompt up.
    const refused = (): LinkResult => {
      onState({ phase: "failed", failure: "request_failed", deviceName: request.deviceName });
      return { ok: false, failure: "request_failed" };
    };
    const keys = await ports.keys.get().catch(() => null);
    if (!keys?.deviceId || !keys.accountPrivateKeyPkcs8 || !keys.established) return refused();
    const view = await ports.api.getLink(request.rid).catch(() => null);
    if (!view?.newDeviceId) return refused();
    return runExistingDeviceLink({
      transport: transport(ports),
      rid: request.rid,
      newDeviceId: view.newDeviceId,
      accountId: keys.accountId ?? "",
      deviceId: keys.deviceId,
      accountPrivatePkcs8: keys.accountPrivateKeyPkcs8,
      deviceName: request.deviceName,
      requestedAt: request.requestedAt,
      approve: async () => !cancelled,
      readCode,
      sleep: options.sleep,
      onState,
    });
  };

  return {
    async start() {
      cancelled = false;
      let keys = await ports.keys.get();
      if (!keys.deviceId && ports.keys.ensureDevice) {
        await ports.keys.ensureDevice();
        keys = await ports.keys.get();
      }
      if (!keys.deviceId) return { ok: false, failure: "request_failed" };
      const accountPublicKey = await ports.api.getAccountPublicKey();
      if (!accountPublicKey) return { ok: false, failure: "request_failed" };
      return runNewDeviceLink({
        transport: transport(ports),
        onStarted: (rid) => ownRequests.add(rid),
        accountId: keys.accountId ?? "",
        deviceId: keys.deviceId,
        accountPublicKey,
        sleep: options.sleep,
        onState,
        async proveAndWrap(pkcs8) {
          if (!constantTimeEqual(await accountPublicKeyFromPrivateKey(pkcs8), accountPublicKey)) {
            throw new Error("key mismatch");
          }
          const challenge = await ports.api.establishChallenge(keys.deviceId!);
          const response = await computeEstablishmentProof({
            accountPrivateKey: await crypto.subtle.importKey(
              "pkcs8",
              pkcs8 as unknown as ArrayBuffer,
              { name: "X25519" },
              false,
              ["deriveBits"],
            ),
            accountPublicKey,
            serverPublicKey: fromB64(challenge.serverEphemeralPub),
            accountId: keys.accountId ?? "",
            deviceId: keys.deviceId!,
            nonce: fromB64(challenge.nonce),
            challengeId: challenge.challengeId,
          });
          await ports.api.establishProof(keys.deviceId!, challenge.challengeId, response);
          await ports.keys.storeLinkedKeys(pkcs8);
        },
      });
    },

    async incoming(request) {
      if (ownRequests.has(request.rid)) return false;
      cancelled = false;
      const keys = await ports.keys.get();
      if (!keys.established) return false;
      let deviceName = request.deviceName;
      try {
        const view = await ports.api.getLink(request.rid);
        if (view.newDeviceId && ports.api.deviceName) {
          deviceName = (await ports.api.deviceName(view.newDeviceId)) ?? deviceName;
        }
      } catch {
        // Keep the caller's placeholder if the request vanished.
      }
      incoming = { ...request, deviceName };
      onState({ phase: "commit", deviceName, requestedAt: request.requestedAt });
      return true;
    },

    async approve() {
      if (approvalInFlight) return approvalInFlight;
      if (!incoming) return { ok: false, failure: "request_failed" };
      const request = incoming;
      approvalInFlight = approveOnce(request).finally(() => {
        approvalInFlight = null;
      });
      return approvalInFlight;
    },

    async reject() {
      cancelled = true;
      if (incoming) await ports.api.cancelLink(incoming.rid, "cancelled").catch(() => undefined);
      settleCancelled();
      onState({ phase: "failed", failure: "cancelled", deviceName: incoming?.deviceName });
      return { ok: false, failure: "cancelled" };
    },

    typeCode(code) {
      if (!resolveCode) return false;
      resolveCode(code);
      resolveCode = null;
      rejectCode = null;
      return true;
    },

    async cancel() {
      cancelled = true;
      if (incoming) await ports.api.cancelLink(incoming.rid, "cancelled").catch(() => undefined);
      settleCancelled();
      onState({ phase: "failed", failure: "cancelled" });
      return { ok: false, failure: "cancelled" };
    },

    terminal(outcome, rid) {
      if (rid && rid !== incoming?.rid && !ownRequests.has(rid)) return;
      settleCancelled();
      if (outcome === "linked") onState({ phase: "linked" });
      else onState({ phase: "failed", failure: outcome === "mismatch" ? "mismatch" : "cancelled" });
    },
  };
}
