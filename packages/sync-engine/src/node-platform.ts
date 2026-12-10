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
import { Readable } from "node:stream";
import { createBlobIdHasher } from "@gumply/sync-crypto";
import { configurePlatform } from "./platform.js";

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
  blobIdHasher: createBlobIdHasher,
});
