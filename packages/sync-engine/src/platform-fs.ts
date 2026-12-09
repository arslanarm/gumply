/** Drop-in `node:fs[/promises]` surface, delegated to the configured platform. */
import type * as Fsp from "node:fs/promises";
import type { ReadStream } from "node:fs";
import { platform } from "./platform.js";

export interface EngineFs {
  mkdir: typeof Fsp.mkdir;
  open: typeof Fsp.open;
  readdir: typeof Fsp.readdir;
  readFile: typeof Fsp.readFile;
  rename: typeof Fsp.rename;
  rm: typeof Fsp.rm;
  stat: typeof Fsp.stat;
  unlink: typeof Fsp.unlink;
  writeFile: typeof Fsp.writeFile;
  lstat: typeof Fsp.lstat;
  createReadStream(path: string): ReadStream;
}

function delegate<K extends keyof EngineFs>(name: K): EngineFs[K] {
  return ((...args: unknown[]) =>
    (platform().fs[name] as unknown as (...inner: unknown[]) => unknown)(...args)) as EngineFs[K];
}

export const mkdir = delegate("mkdir");
export const open = delegate("open");
export const readdir = delegate("readdir");
export const readFile = delegate("readFile");
export const rename = delegate("rename");
export const rm = delegate("rm");
export const stat = delegate("stat");
export const unlink = delegate("unlink");
export const writeFile = delegate("writeFile");
export const lstat = delegate("lstat");
export const createReadStream = delegate("createReadStream");
