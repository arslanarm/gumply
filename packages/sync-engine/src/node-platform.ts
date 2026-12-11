/**
 * The Node implementation of the engine platform (desktop main process).
 *
 * This is the only module in the package that imports `node:*` at runtime.
 * Importing it configures the platform as a side effect; the desktop's shims
 * and `index.ts` import it before the engine modules run. A browser platform
 * (B9b) replaces it without touching the engine sources.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as nodePath from "node:path";
import * as nodeCrypto from "node:crypto";
import * as nodeZlib from "node:zlib";
import type { VaultKey } from "@gumply/sync-crypto";
import { Readable } from "node:stream";
import { BLOB_ID_CONTEXT } from "@gumply/sync-crypto";
import { configurePlatform } from "./platform.js";

/**
 * HKDF(vault key, salt = vault id, info = blob-id v1) + a Node streaming HMAC.
 * Deliberately duplicated from `@gumply/sync-crypto/node`: the clean desktop
 * build has no sync-crypto `dist` and its esbuild alias covers only the root
 * entry, so importing the subpath would break the clean build. B9-3 guards both.
 */
async function nodeBlobIdHasher(vaultKey: VaultKey, vaultId: string) {
  if (!(vaultKey instanceof Uint8Array)) throw new Error("node blob-id hasher needs raw vault-key bytes");
  const ikm = await crypto.subtle.importKey("raw", vaultKey as unknown as BufferSource, "HKDF", false, ["deriveBits"]);
  const raw = new Uint8Array(
    await crypto.subtle.deriveBits(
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
  const hmac = nodeCrypto.createHmac("sha256", Buffer.from(raw));
  return {
    update: (chunk: Uint8Array) => hmac.update(chunk),
    digest: () => `b${Buffer.from(hmac.digest()).toString("base64url")}`,
  };
}

configurePlatform({
  fs: {
    mkdir: fsp.mkdir,
    open: fsp.open,
    readdir: fsp.readdir,
    readFile: fsp.readFile,
    rename: fsp.rename,
    rm: fsp.rm,
    stat: fsp.stat,
    unlink: fsp.unlink,
    writeFile: fsp.writeFile,
    lstat: fsp.lstat,
    createReadStream: (path: string) => fs.createReadStream(path),
  },
  path: nodePath,
  crypto: { createHash: nodeCrypto.createHash, randomBytes: nodeCrypto.randomBytes },
  zlib: { deflateSync: nodeZlib.deflateSync, inflateSync: nodeZlib.inflateSync },
  stream: { from: Readable.from.bind(Readable), fromWeb: Readable.fromWeb.bind(Readable) },
  blobIdHasher: nodeBlobIdHasher,
});
