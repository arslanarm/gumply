/**
 * The platform seam of the sync engine (plan/web-app §6, §8 B9).
 *
 * Every Node-specific capability the engine needs — app-data and vault
 * filesystem access, path handling, hashing, compression and byte streams — is
 * reached through a configured `EnginePlatform`. The engine modules themselves
 * import the drop-in `platform-*` wrappers, never `node:*`, so the same sources
 * can run in the browser Worker once a web platform is supplied (B9b).
 *
 * The desktop installs the Node implementation by importing `node-platform.ts`;
 * `index.ts` does that for the Node entry point. A browser entry will install
 * WebCrypto/OPFS implementations instead.
 */
import type { EngineFs } from "./platform-fs.js";
import type { EnginePath } from "./platform-path.js";
import type { EngineCrypto } from "./platform-crypto.js";
import type { EngineZlib } from "./platform-zlib.js";
import type { EngineStream } from "./platform-stream.js";

/** Incremental HMAC used to compute blob ids while streaming a large file. */
export interface BlobIdHasher {
  update(chunk: Uint8Array): void;
  digest(): string;
}

export interface EnginePlatform {
  fs: EngineFs;
  path: EnginePath;
  crypto: EngineCrypto;
  zlib: EngineZlib;
  stream: EngineStream;
  /**
   * The streaming blob-id HMAC. Node uses `node:crypto`; the browser supplies a
   * pure-JS SHA-256/HMAC (WebCrypto has no incremental HMAC). It must equal
   * `computeBlobId` for the same bytes (B9-3).
   */
  blobIdHasher(vaultKey: Uint8Array, vaultId: string): Promise<BlobIdHasher>;
  /** Injectable clock for tests that need to advance time. */
  now?: () => Date;
}

let current: EnginePlatform | null = null;

export function configurePlatform(platform: EnginePlatform): void {
  current = platform;
}

export function platform(): EnginePlatform {
  if (!current) throw new Error("sync-engine: no platform configured (import node-platform.ts)");
  return current;
}
