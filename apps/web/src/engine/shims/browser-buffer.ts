// Minimal Buffer for the spike: the server uses `Buffer.from`, `.equals`,
// `.subarray`, `.toString(hex|base64|utf8)` and `Buffer.concat`. `buffer` isn't
// a dependency of the repo, so this keeps the worker self-contained. Being a
// real Uint8Array subclass keeps `.length`, indexing and iteration working.

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.length % 2 === 0 ? hex : `0${hex}`;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

// Node's Buffer.from(value, encoding) does not match Uint8Array.from's signature.
// @ts-expect-error -- intentional: the shim mirrors Node, not the typed array.
export class Buffer extends Uint8Array {
  static override from(value: string | ArrayBuffer | ArrayLike<number>, encoding: string = "utf8"): Buffer {
    if (typeof value === "string") {
      if (encoding === "hex") return new Buffer(hexToBytes(value));
      if (encoding === "base64") return new Buffer(base64ToBytes(value));
      if (encoding === "latin1" || encoding === "binary" || encoding === "ascii") {
        const out = new Uint8Array(value.length);
        for (let i = 0; i < value.length; i += 1) out[i] = value.charCodeAt(i) & 0xff;
        return new Buffer(out);
      }
      return new Buffer(encoder.encode(value));
    }
    if (value instanceof ArrayBuffer) return new Buffer(new Uint8Array(value.slice(0)));
    return new Buffer(value);
  }

  static concat(list: ReadonlyArray<Uint8Array>, totalLength?: number): Buffer {
    const length = totalLength ?? list.reduce((sum, item) => sum + item.length, 0);
    const out = new Buffer(length);
    let at = 0;
    for (const item of list) {
      const remaining = length - at;
      if (remaining <= 0) break;
      out.set(item.length > remaining ? item.subarray(0, remaining) : item, at);
      at += item.length;
    }
    return out;
  }

  static isBuffer(value: unknown): value is Buffer {
    return value instanceof Buffer;
  }

  static alloc(size: number): Buffer {
    return new Buffer(size);
  }

  /** Node's `Buffer.byteLength` (the sync engine's commit/name sizing uses it). */
  static byteLength(value: string | Uint8Array, encoding: string = "utf8"): number {
    if (typeof value !== "string") return value.byteLength;
    if (encoding === "hex") return Math.floor(value.length / 2);
    if (encoding === "base64") return base64ToBytes(value).length;
    if (encoding === "latin1" || encoding === "binary" || encoding === "ascii") return value.length;
    return encoder.encode(value).length;
  }

  static allocUnsafe(size: number): Buffer {
    return new Buffer(size);
  }

  equals(other: Uint8Array): boolean {
    if (this.length !== other.length) return false;
    for (let i = 0; i < this.length; i += 1) if (this[i] !== other[i]) return false;
    return true;
  }

  compare(other: Uint8Array): number {
    const length = Math.min(this.length, other.length);
    for (let i = 0; i < length; i += 1) if (this[i] !== other[i]) return this[i]! - other[i]!;
    return this.length - other.length;
  }

  override subarray(start?: number, end?: number): Buffer {
    return Buffer.from(super.subarray(start, end));
  }

  override slice(start?: number, end?: number): Buffer {
    return this.subarray(start, end);
  }

  override toString(encoding: string = "utf8", start?: number, end?: number): string {
    const bytes = super.subarray(start, end);
    if (encoding === "hex") return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (encoding === "base64") return bytesToBase64(bytes);
    if (encoding === "latin1" || encoding === "binary" || encoding === "ascii") {
      let out = "";
      for (const byte of bytes) out += String.fromCharCode(byte);
      return out;
    }
    return decoder.decode(bytes);
  }
}

export default { Buffer };
