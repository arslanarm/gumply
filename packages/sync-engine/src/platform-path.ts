/** Drop-in `node:path` surface, delegated to the configured platform. */
import type * as NodePath from "node:path";
import { platform } from "./platform.js";

export interface EnginePath {
  join: typeof NodePath.join;
  dirname: typeof NodePath.dirname;
  resolve: typeof NodePath.resolve;
  relative: typeof NodePath.relative;
  normalize: typeof NodePath.normalize;
  isAbsolute: typeof NodePath.isAbsolute;
  sep: string;
}

export const join: EnginePath["join"] = (...parts: string[]) => platform().path.join(...parts);
export const dirname: EnginePath["dirname"] = (path: string) => platform().path.dirname(path);
export const resolve: EnginePath["resolve"] = (...parts: string[]) => platform().path.resolve(...parts);
export const relative: EnginePath["relative"] = (from: string, to: string) => platform().path.relative(from, to);
export const normalize: EnginePath["normalize"] = (path: string) => platform().path.normalize(path);
export const isAbsolute: EnginePath["isAbsolute"] = (path: string) => platform().path.isAbsolute(path);

/** Platform separator. Read without importing `node:path` (browser has none). */
export const sep: string =
  typeof process !== "undefined" && process.platform === "win32" ? "\\" : "/";
