/** Drop-in `node:crypto` surface (createHash, randomBytes), delegated to the platform. */
import type * as NodeCrypto from "node:crypto";
import { platform } from "./platform.js";

export interface EngineCrypto {
  createHash: typeof NodeCrypto.createHash;
  randomBytes: typeof NodeCrypto.randomBytes;
}

export const createHash: EngineCrypto["createHash"] = (algorithm) => platform().crypto.createHash(algorithm);
export const randomBytes: EngineCrypto["randomBytes"] = ((size: number) =>
  platform().crypto.randomBytes(size)) as EngineCrypto["randomBytes"];
