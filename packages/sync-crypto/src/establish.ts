/**
 * Device establishment proof (S6). A device proves it holds the account private
 * key without sending it: ECDH with a server ephemeral key, HKDF, then an HMAC
 * over the challenge id. The server stores only the ephemeral private key for the
 * challenge's lifetime.
 */
import { concatBytes, constantTimeEqual } from "./bytes.js";
import { subtle } from "./env.js";

const textEncoder = new TextEncoder();

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function lp(value: Uint8Array | string): Uint8Array {
  const bytes = typeof value === "string" ? textEncoder.encode(value) : value;
  return concatBytes([u32(bytes.length), bytes]);
}

export interface EstablishKeyParams {
  /** ECDH between the account private key and the server ephemeral public key. */
  sharedSecret: Uint8Array;
  nonce: Uint8Array;
  accountId: string;
  deviceId: string;
  accountPublicKey: Uint8Array;
  serverEphemeralPub: Uint8Array;
}

/** HKDF-SHA256(ikm = ECDH, salt = nonce, info = "gumply-establish/v1" ‖ fields). */
export async function deriveEstablishKey(params: EstablishKeyParams): Promise<Uint8Array> {
  const { sharedSecret, nonce, accountId, deviceId, accountPublicKey, serverEphemeralPub } = params;
  const ikm = await subtle().importKey("raw", sharedSecret as BufferSource, "HKDF", false, ["deriveBits"]);
  const info = concatBytes([
    textEncoder.encode("gumply-establish/v1"),
    lp(accountId),
    lp(deviceId),
    lp(accountPublicKey),
    lp(serverEphemeralPub),
  ]);
  const bits = await subtle().deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: nonce as BufferSource, info: info as BufferSource },
    ikm,
    256,
  );
  return new Uint8Array(bits);
}

export async function establishResponse(key: Uint8Array, challengeId: string): Promise<Uint8Array> {
  const hmacKey = await subtle().importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = concatBytes([textEncoder.encode("gumply-establish/v1/response"), lp(challengeId)]);
  return new Uint8Array(await subtle().sign("HMAC", hmacKey, message as BufferSource));
}

/** Client side: derive the response from the account private key. */
export async function deviceEstablishResponse(
  params: Omit<EstablishKeyParams, "sharedSecret"> & { accountPrivateKey: CryptoKey; challengeId: string },
): Promise<Uint8Array> {
  const shared = new Uint8Array(
    await subtle().deriveBits(
      { name: "X25519", public: (await subtle().importKey("raw", params.serverEphemeralPub as BufferSource, { name: "X25519" }, false, [])) },
      params.accountPrivateKey,
      256,
    ),
  );
  const key = await deriveEstablishKey({ ...params, sharedSecret: shared });
  return establishResponse(key, params.challengeId);
}

/** Server side: derive the expected response from its ephemeral private key. */
export async function serverEstablishResponse(
  params: Omit<EstablishKeyParams, "sharedSecret"> & { serverEphemeralPrivateKey: CryptoKey; challengeId: string },
): Promise<Uint8Array> {
  const accountPublic = await subtle().importKey(
    "raw",
    params.accountPublicKey as BufferSource,
    { name: "X25519" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await subtle().deriveBits({ name: "X25519", public: accountPublic }, params.serverEphemeralPrivateKey, 256),
  );
  const key = await deriveEstablishKey({ ...params, sharedSecret: shared });
  return establishResponse(key, params.challengeId);
}

export function establishResponsesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return constantTimeEqual(a, b);
}
