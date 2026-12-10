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
import { createBrowserEngineFs } from "./sync-fs.js";
import { runBrowserRound } from "./sync-round.js";

installBrowserPlatform({ fs: createBrowserEngineFs() });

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
  const fs = platform().fs;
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
  const zlibRoundTrip = inflated.length === plaintext.length && inflated.every((byte, index) => byte === plaintext[index]);

  return {
    hmacMatches: digest === expected,
    digest,
    fsRoundTrip,
    manifestPath: manifestPath("a/b.md"),
    zlibRoundTrip,
  };
}

interface RoundMessage {
  type: "round";
  baseUrl: string;
  vaultId: string;
  account: string;
  device: string;
}

async function runRound(message: RoundMessage) {
  const fs = platform().fs;
  const encode = (text: string) => new TextEncoder().encode(text);
  await fs.mkdir("/vault", { recursive: true });
  await fs.writeFile("/vault/one.md", encode("# One\n\nfirst page\n"));
  await fs.writeFile("/vault/two.md", encode("# Two\n\nsecond page\n"));
  return runBrowserRound({
    baseUrl: message.baseUrl,
    vaultId: message.vaultId,
    account: message.account,
    device: message.device,
    deviceName: "Browser",
    token: "token",
    deviceSession: "session",
  });
}

self.onmessage = (event: MessageEvent) => {
  const data = event.data as { type?: string } | null;
  if (!data) return;
  const work =
    data.type === "run"
      ? run()
      : data.type === "round"
        ? runRound(data as unknown as RoundMessage)
        : null;
  if (!work) return;
  work
    .then((result) => (self as unknown as Worker).postMessage({ type: data.type === "round" ? "round-result" : "result", ...result }))
    .catch((error: unknown) =>
      (self as unknown as Worker).postMessage({ type: "error", error: error instanceof Error ? error.message : String(error) }),
    );
};
