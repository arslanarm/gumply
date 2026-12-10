/**
 * Node-only crypto helpers (`plan/web-app` §1: the package's root is
 * WebCrypto-only so it can run in a browser). This subpath may import
 * `node:*`; desktop uses it, the browser bundle never does.
 */
import { createHmac } from "node:crypto";
import { toBase64Url } from "./bytes.js";
import { subtle } from "./env.js";
import { BLOB_ID_CONTEXT } from "./objects.js";

/** Incremental keyed blob id for large files (E9); raw `Kid` stays inside. */
export async function createBlobIdHasher(
  vaultKey: Uint8Array,
  vaultId: string,
): Promise<{ update(chunk: Uint8Array): void; digest(): string }> {
  if (!(vaultKey instanceof Uint8Array) || vaultKey.length !== 32) throw new Error("bad vault key");
  if (typeof vaultId !== "string" || vaultId.length === 0) throw new Error("bad vault id");
  const ikm = await subtle().importKey("raw", vaultKey as unknown as BufferSource, "HKDF", false, ["deriveBits"]);
  const raw = new Uint8Array(
    await subtle().deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new TextEncoder().encode(vaultId) as unknown as BufferSource,
        info: new TextEncoder().encode(BLOB_ID_CONTEXT) as unknown as BufferSource,
      },
      ikm,
      256,
    ),
  );
  const hmac = createHmac("sha256", raw);
  return {
    update: (chunk) => hmac.update(chunk),
    digest: () => `b${toBase64Url(new Uint8Array(hmac.digest()))}`,
  };
}
