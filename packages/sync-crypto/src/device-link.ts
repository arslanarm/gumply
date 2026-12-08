/**
 * Device-link protocol crypto (spec/sync-device-link). Opaque to the server:
 * commitment, transcript/code, HKDF key and the AES-GCM payload.
 */
import { concatBytes, lengthPrefixed, bs } from "./bytes.js";
import { randomBytes, subtle } from "./env.js";

const textEncoder = new TextEncoder();
const LINK_VERSION = "gumply-link-v1";

export interface LinkCommitmentParams {
  rid: string;
  pkN: Uint8Array;
  pkE: Uint8Array;
  nE: Uint8Array;
}

export async function linkCommitment(params: LinkCommitmentParams): Promise<Uint8Array> {
  return sha256(
    concatBytes([
      textEncoder.encode(`${LINK_VERSION}/commit`),
      lengthPrefixed(params.rid),
      lengthPrefixed(params.pkN),
      lengthPrefixed(params.pkE),
      lengthPrefixed(params.nE),
    ]),
  );
}

export interface LinkTranscriptParams {
  rid: string;
  accountId: string;
  deviceId: string;
  pkN: Uint8Array;
  pkE: Uint8Array;
  nN: Uint8Array;
  nE: Uint8Array;
}

export async function linkTranscript(params: LinkTranscriptParams): Promise<Uint8Array> {
  return sha256(
    concatBytes([
      textEncoder.encode(`${LINK_VERSION}/transcript`),
      lengthPrefixed(params.rid),
      lengthPrefixed(params.accountId),
      lengthPrefixed(params.deviceId),
      lengthPrefixed(params.pkN),
      lengthPrefixed(params.pkE),
      lengthPrefixed(params.nN),
      lengthPrefixed(params.nE),
    ]),
  );
}

/** The 6-digit code both screens compare, from the transcript. */
export async function linkCode(transcript: Uint8Array): Promise<string> {
  const digest = await sha256(concatBytes([textEncoder.encode(`${LINK_VERSION}/code`), lengthPrefixed(transcript)]));
  const value = new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0, false) % 1_000_000;
  return String(value).padStart(6, "0");
}

export interface LinkKeyParams {
  privateKey: CryptoKey;
  peerPublicKey: Uint8Array;
  transcript: Uint8Array;
}

/** K = HKDF-SHA256(ikm = ECDH, salt = T, info = "gumply-link-v1/key"), as an AES-GCM key. */
export async function linkSharedKey(params: LinkKeyParams): Promise<CryptoKey> {
  const peer = await subtle().importKey("raw", bs(params.peerPublicKey), { name: "X25519" }, false, []);
  const shared = await subtle().deriveBits({ name: "X25519", public: peer }, params.privateKey, 256);
  const ikm = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: bs(params.transcript),
      info: bs(textEncoder.encode(`${LINK_VERSION}/key`)),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export interface LinkPayloadParams {
  key: CryptoKey;
  accountPrivatePkcs8: Uint8Array;
  rid: string;
  accountId: string;
  deviceId: string;
}

const payloadAad = (rid: string, accountId: string, deviceId: string) =>
  concatBytes([
    lengthPrefixed(`${LINK_VERSION}/payload`),
    lengthPrefixed(rid),
    lengthPrefixed(accountId),
    lengthPrefixed(deviceId),
  ]);

/** ct = [nonce:12][AES-GCM(account private key)+tag]; AAD binds rid, account and device. */
export async function sealLinkPayload(params: LinkPayloadParams): Promise<Uint8Array> {
  const nonce = randomBytes(12);
  const cipher = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv: bs(nonce), additionalData: bs(payloadAad(params.rid, params.accountId, params.deviceId)) },
      params.key,
      bs(params.accountPrivatePkcs8),
    ),
  );
  return concatBytes([nonce, cipher]);
}

export async function openLinkPayload(params: LinkPayloadParams & { ct: Uint8Array }): Promise<Uint8Array> {
  if (params.ct.length < 12 + 16) throw new Error("invalid link payload");
  return new Uint8Array(
    await subtle().decrypt(
      {
        name: "AES-GCM",
        iv: bs(params.ct.slice(0, 12)),
        additionalData: bs(payloadAad(params.rid, params.accountId, params.deviceId)),
      },
      params.key,
      bs(params.ct.slice(12)),
    ),
  );
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest("SHA-256", bs(data)));
}
