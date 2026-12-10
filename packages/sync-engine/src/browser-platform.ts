/**
 * The browser platform for the sync engine (plan/web-app §6, §8 B9-2).
 *
 * It uses only web APIs: WebCrypto for the HKDF key and for encrypting frames,
 * a small incremental pure-JS SHA-256/HMAC for the streaming blob-id (WebCrypto
 * has no incremental HMAC), and `fflate` for the snapshot compression. The
 * filesystem and byte streams come from the host (B1's Worker storage) so this
 * entry never imports `node:*` or `node-platform`.
 *
 * The Worker installs it once before the engine runs:
 *   installBrowserPlatform({ fs });   // fs from apps/web's engine storage
 */
import { unzlibSync, zlibSync } from "fflate";
import { configurePlatform, type BlobIdHasher, type EnginePlatform } from "./platform.js";
import type { EngineFs } from "./platform-fs.js";
import type { EngineStream } from "./platform-stream.js";

// Mirrors sync-crypto's BLOB_ID_CONTEXT (objects.ts); the HMAC vector test guards drift.
const BLOB_ID_CONTEXT = "gumply-sync/blob-id/v1";

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));

/** Incremental SHA-256 (fits large streams without buffering the whole file). */
export class Sha256 {
  private readonly state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly buffer = new Uint8Array(64);
  private buffered = 0;
  private total = 0;

  update(data: Uint8Array): this {
    this.total += data.length;
    let offset = 0;
    if (this.buffered > 0) {
      const take = Math.min(64 - this.buffered, data.length);
      this.buffer.set(data.subarray(0, take), this.buffered);
      this.buffered += take;
      offset += take;
      if (this.buffered === 64) {
        this.compress(this.buffer, 0);
        this.buffered = 0;
      }
    }
    while (offset + 64 <= data.length) {
      this.compress(data, offset);
      offset += 64;
    }
    if (offset < data.length) {
      this.buffer.set(data.subarray(offset), 0);
      this.buffered = data.length - offset;
    }
    return this;
  }

  digest(): Uint8Array {
    const high = Math.floor(this.total / 0x20000000);
    const low = ((this.total % 0x20000000) * 8) >>> 0;
    const padded = new Uint8Array(this.buffered < 56 ? 64 : 128);
    padded.set(this.buffer.subarray(0, this.buffered));
    padded[this.buffered] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, high);
    view.setUint32(padded.length - 4, low);
    for (let offset = 0; offset < padded.length; offset += 64) this.compress(padded, offset);
    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let index = 0; index < 8; index += 1) outView.setUint32(index * 4, this.state[index]!);
    return out;
  }

  private compress(chunk: Uint8Array, offset: number): void {
    const w = new Uint32Array(64);
    const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let index = 0; index < 16; index += 1) w[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotr(w[index - 15]!, 7) ^ rotr(w[index - 15]!, 18) ^ (w[index - 15]! >>> 3);
      const s1 = rotr(w[index - 2]!, 17) ^ rotr(w[index - 2]!, 19) ^ (w[index - 2]! >>> 10);
      w[index] = (w[index - 16]! + s0 + w[index - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = this.state as unknown as number[];
    for (let index = 0; index < 64; index += 1) {
      const S1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const temp1 = (h! + S1 + ch + K[index]! + w[index]!) >>> 0;
      const S0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d! + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    this.state[0] = (this.state[0]! + a!) >>> 0;
    this.state[1] = (this.state[1]! + b!) >>> 0;
    this.state[2] = (this.state[2]! + c!) >>> 0;
    this.state[3] = (this.state[3]! + d!) >>> 0;
    this.state[4] = (this.state[4]! + e!) >>> 0;
    this.state[5] = (this.state[5]! + f!) >>> 0;
    this.state[6] = (this.state[6]! + g!) >>> 0;
    this.state[7] = (this.state[7]! + h!) >>> 0;
  }
}

/** Incremental HMAC-SHA-256. */
export class HmacSha256 {
  private readonly inner = new Sha256();
  private readonly outer = new Sha256();
  private done = false;

  constructor(key: Uint8Array) {
    const block = new Uint8Array(64);
    block.set(key.length > 64 ? new Sha256().update(key).digest() : key);
    const ipad = block.map((byte) => byte ^ 0x36);
    const opad = block.map((byte) => byte ^ 0x5c);
    this.inner.update(ipad);
    this.outer.update(opad);
  }

  update(data: Uint8Array): this {
    this.inner.update(data);
    return this;
  }

  digest(): Uint8Array {
    if (!this.done) {
      this.outer.update(this.inner.digest());
      this.done = true;
    }
    return this.outer.digest();
  }
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The browser streaming blob-id hasher: derive the same HKDF key sync-crypto's
 * `deriveBlobIdKey` uses (HMAC key = HKDF(vaultKey, salt = vaultId, info =
 * blob-id v1)) with WebCrypto, then HMAC incrementally in JS.
 */
export async function browserBlobIdHasher(vaultKey: Uint8Array, vaultId: string): Promise<BlobIdHasher> {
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
  const hmac = new HmacSha256(raw);
  return {
    update: (chunk) => hmac.update(chunk),
    digest: () => `b${base64url(hmac.digest())}`,
  };
}

const browserCrypto = {
  createHash(_algorithm: string) {
    const hash = new Sha256();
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
