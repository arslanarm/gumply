/** Shared byte helpers for the E4 merges (`spec/sync-manifest` §7.3). */
import type { MergeResult } from "./merge-page.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

export function encode(text: string): Uint8Array {
  return encoder.encode(text);
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Strict UTF-8; null on invalid bytes. */
export function decode(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((item, index) => deepEqual(item, other[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  const otherKeys = Object.keys(right);
  return keys.length === otherKeys.length && keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
}

export function fail(): MergeResult {
  return { ok: false };
}

export function ok(bytes: Uint8Array): MergeResult {
  return { ok: true, bytes };
}

/**
 * The §7.3 shortcuts on exact bytes, then strict decoding and the merge itself.
 * A throw from `merge` is a failure, never a lossy success.
 */
export function mergeText(
  base: Uint8Array,
  local: Uint8Array,
  remote: Uint8Array,
  merge: (base: string, local: string, remote: string) => string | null,
): MergeResult {
  if (equalBytes(local, remote)) return ok(local);
  if (equalBytes(local, base)) return ok(remote);
  if (equalBytes(remote, base)) return ok(local);
  const b = decode(base);
  const l = decode(local);
  const r = decode(remote);
  if (b === null || l === null || r === null) return fail();
  try {
    const merged = merge(b, l, r);
    return merged === null ? fail() : ok(encode(merged));
  } catch {
    return fail();
  }
}
