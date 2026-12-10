/** Drop-in `node:zlib` surface (deflateSync/inflateSync), delegated to the platform. */
import type * as NodeZlib from "node:zlib";
import { platform } from "./platform.js";

export interface EngineZlib {
  deflateSync: typeof NodeZlib.deflateSync;
  inflateSync: typeof NodeZlib.inflateSync;
}

export const deflateSync: EngineZlib["deflateSync"] = ((...args: unknown[]) =>
  (platform().zlib.deflateSync as unknown as (...inner: unknown[]) => unknown)(...args)) as EngineZlib["deflateSync"];
export const inflateSync: EngineZlib["inflateSync"] = ((...args: unknown[]) =>
  (platform().zlib.inflateSync as unknown as (...inner: unknown[]) => unknown)(...args)) as EngineZlib["inflateSync"];
