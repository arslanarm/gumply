/**
 * The browser platform for the sync engine (plan/web-app §6, §8 B9-2).
 *
 * It uses only web APIs plus two vetted libraries: WebCrypto for the HKDF key
 * and frame encryption, `@noble/hashes` (same 1.8.0 as L-E1) for the incremental
 * SHA-256/HMAC behind the streaming blob-id (WebCrypto has no incremental HMAC),
 * and `fflate` for the snapshot compression. The filesystem and byte streams
 * come from the host (B1's Worker storage), so this entry never imports
 * `node:*` or `node-platform`.
 *
 * The Worker installs it once before the engine runs:
 *   installBrowserPlatform({ fs });   // fs from apps/web's engine storage
 */
import { BLOB_ID_CONTEXT, type VaultKey } from "@gumply/sync-crypto";
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { unzlibSync, zlibSync } from "fflate";
import { configurePlatform, type BlobIdHasher, type EnginePlatform } from "./platform.js";
import type { EngineFs } from "./platform-fs.js";
import type { EngineStream } from "./platform-stream.js";

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The browser streaming blob-id hasher: derive the same HKDF key sync-crypto's
 * `deriveBlobIdKey` uses (HMAC key = HKDF(vaultKey, salt = vaultId, info =
 * blob-id v1)) with WebCrypto, then HMAC incrementally with `@noble/hashes`.
 */
export async function browserBlobIdHasher(vaultKey: VaultKey, vaultId: string): Promise<BlobIdHasher> {
  const ikm = vaultKey instanceof Uint8Array ? await crypto.subtle.importKey("raw", vaultKey as unknown as BufferSource, "HKDF", false, ["deriveBits"]) : vaultKey;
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
  const mac = hmac.create(sha256, raw);
  return {
    update: (chunk) => mac.update(chunk),
    digest: () => `b${base64url(mac.digest())}`,
  };
}

const browserCrypto = {
  createHash(algorithm: string) {
    if (algorithm !== "sha256") throw new Error(`unsupported hash: ${algorithm}`);
    const hash = sha256.create();
    return {
      update(data: string | Uint8Array) {
        hash.update(typeof data === "string" ? new TextEncoder().encode(data) : data);
        return this;
      },
      digest(encoding?: "hex" | "base64") {
        const bytes = hash.digest();
        if (encoding === "hex") return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
        if (encoding === "base64") return btoa(String.fromCharCode(...bytes));
        return bytes;
      },
    };
  },
  randomBytes(size: number) {
    const bytes = new Uint8Array(size);
    crypto.getRandomValues(bytes);
    return bytes;
  },
} as unknown as EnginePlatform["crypto"];

function normalize(input: string): string {
  const absolute = input.startsWith("/");
  const parts: string[] = [];
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0) parts.pop();
      else if (!absolute) parts.push("..");
      continue;
    }
    parts.push(segment);
  }
  const out = parts.join("/");
  if (absolute) return `/${out}`;
  return out === "" ? "." : out;
}

const browserPath = {
  sep: "/",
  normalize,
  join: (...parts: string[]) => normalize(parts.filter(Boolean).join("/")),
  dirname: (path: string) => {
    const trimmed = path.replace(/\/+$/, "");
    const index = trimmed.lastIndexOf("/");
    if (index <= 0) return trimmed.startsWith("/") ? "/" : ".";
    return trimmed.slice(0, index);
  },
  resolve: (...parts: string[]) => {
    let joined = "";
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const part = parts[index];
      if (!part) continue;
      joined = joined ? `${part}/${joined}` : part;
      if (part.startsWith("/")) break;
    }
    return normalize(joined.startsWith("/") ? joined : `/${joined}`);
  },
  relative: (from: string, to: string) => {
    const fromParts = normalize(from).split("/").filter(Boolean);
    const toParts = normalize(to).split("/").filter(Boolean);
    let common = 0;
    while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common += 1;
    const up = new Array(fromParts.length - common).fill("..");
    return [...up, ...toParts.slice(common)].join("/") || ".";
  },
  isAbsolute: (path: string) => path.startsWith("/"),
} as unknown as EnginePlatform["path"];

const browserZlib = {
  deflateSync: (data: Uint8Array) => zlibSync(new Uint8Array(data)),
  inflateSync: (data: Uint8Array) => unzlibSync(new Uint8Array(data)),
} as unknown as EnginePlatform["zlib"];

const browserStream = {
  from: (iterable: Iterable<unknown>) =>
    new ReadableStream({
      async start(controller) {
        for await (const chunk of iterable) controller.enqueue(chunk);
        controller.close();
      },
    }),
  fromWeb: (stream: unknown) => stream,
} as unknown as EngineStream;

export interface BrowserPlatformParts {
  /** The Worker filesystem (B1's storage shims), shaped like the engine's fs port. */
  fs: EngineFs;
  /** Optional byte-stream implementation from the host. */
  stream?: EngineStream;
  /** Injectable clock. */
  now?: () => Date;
}

/** Install the browser platform (call once, before the engine is used). */
export function installBrowserPlatform(parts: BrowserPlatformParts): void {
  configurePlatform({
    fs: parts.fs,
    path: browserPath,
    crypto: browserCrypto,
    zlib: browserZlib,
    stream: parts.stream ?? browserStream,
    blobIdHasher: browserBlobIdHasher,
    now: parts.now,
  });
}
