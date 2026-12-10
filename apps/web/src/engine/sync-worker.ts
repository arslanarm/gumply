/**
 * The sync engine in a browser Worker (plan/web-app §8 B9-2).
 *
 * B1's build bundles this next to the app engine worker, with the same `node:*`
 * shims. It installs `@gumply/sync-engine/browser` over B1's in-memory/OPFS
 * filesystem and answers one `run` message with the results of a few engine
 * operations, so the Playwright browser suite can prove the engine works on the
 * browser platform (not just Node).
 */
import { computeBlobId } from "@gumply/sync-crypto";
import { installBrowserPlatform } from "@gumply/sync-engine/browser";
import { manifestPath, platform } from "@gumply/sync-engine/core";
import type { EngineFs } from "@gumply/sync-engine/platform-fs";
import * as fsPromises from "./storage/fs-promises.js";
import * as fsSync from "./storage/fs-sync.js";

const fs = {
  mkdir: fsPromises.mkdir,
  open: fsPromises.open,
  readdir: fsPromises.readdir,
  readFile: fsPromises.readFile,
  rename: fsPromises.rename,
  rm: fsPromises.rm,
  stat: fsPromises.stat,
  unlink: fsPromises.unlink,
  writeFile: fsPromises.writeFile,
  lstat: fsPromises.lstat,
  createReadStream: fsSync.createReadStream,
} as unknown as EngineFs;

installBrowserPlatform({ fs });

const vaultKey = new Uint8Array(32).map((_, index) => (index * 3 + 1) & 0xff);
const vaultId = "00000000-0000-4000-8000-0000000000cc";

function bytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) out[index] = (index * 11 + 7) & 0xff;
  return out;
}

interface RunResult {
  hmacMatches: boolean;
  digest: string;
  fsRoundTrip: boolean;
  manifestPath: string;
  zlibRoundTrip: boolean;
}

async function run(): Promise<RunResult> {
  const plaintext = bytes(200_000);
  const hasher = await platform().blobIdHasher(vaultKey, vaultId);
  for (let offset = 0; offset < plaintext.length; offset += 4096) {
    hasher.update(plaintext.subarray(offset, Math.min(offset + 4096, plaintext.length)));
  }
  const digest = hasher.digest();
  const expected = await computeBlobId(vaultKey, vaultId, plaintext);

  await fs.writeFile("/worker-check/page.md", plaintext);
  const readBack = await fs.readFile("/worker-check/page.md");
  const fsRoundTrip = readBack.length === plaintext.length && readBack.every((byte, index) => byte === plaintext[index]);

  const compressed = platform().zlib.deflateSync(plaintext);
  const inflated = platform().zlib.inflateSync(compressed);
  const zlibRoundTrip = inflated.length === plaintext.length;

  return {
    hmacMatches: digest === expected,
    digest,
    fsRoundTrip,
    manifestPath: manifestPath("a/b.md"),
    zlibRoundTrip,
  };
}

self.onmessage = (event: MessageEvent) => {
  if (!event.data || event.data.type !== "run") return;
  run()
    .then((result) => (self as unknown as Worker).postMessage({ type: "result", ...result }))
    .catch((error: unknown) =>
      (self as unknown as Worker).postMessage({ type: "error", error: error instanceof Error ? error.message : String(error) }),
    );
};
