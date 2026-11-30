/**
 * Image dimensions from the file's header (#6iqdzmnp, the gallery's masonry).
 *
 * Reads only metadata, never decodes pixels: the browser still renders the
 * original image. Knowing width and height up front lets the grid reserve the
 * right box, so tiles don't jump as they load. Unknown or unsupported bytes
 * return null and the UI falls back to its default aspect box.
 *
 * Supported: PNG, JPEG, GIF, WebP (VP8/VP8L/VP8X), BMP and SVG (width/height
 * or viewBox). AVIF and anything else return null for now.
 */

export interface ImageSize {
  width: number;
  height: number;
}

const be16 = (b: Uint8Array, i: number): number => ((b[i]! << 8) | b[i + 1]!);
const le16 = (b: Uint8Array, i: number): number => (b[i]! | (b[i + 1]! << 8));
const le24 = (b: Uint8Array, i: number): number => (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16));
const le32 = (b: Uint8Array, i: number): number =>
  (b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16) | (b[i + 3]! << 24)) >>> 0;

function positive(width: number, height: number): ImageSize | null {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0
    ? { width: Math.round(width), height: Math.round(height) }
    : null;
}

function png(b: Uint8Array): ImageSize | null {
  if (b.length < 24) return null;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!signature.every((byte, i) => b[i] === byte)) return null;
  // The first chunk must be IHDR; its width/height are big-endian at 16/20.
  return positive(be16(b, 16) * 0x10000 + be16(b, 18), be16(b, 20) * 0x10000 + be16(b, 22));
}

function gif(b: Uint8Array): ImageSize | null {
  if (b.length < 10) return null;
  const header = String.fromCharCode(...b.subarray(0, 6));
  if (header !== "GIF87a" && header !== "GIF89a") return null;
  return positive(le16(b, 6), le16(b, 8));
}

function jpeg(b: Uint8Array): ImageSize | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 1 < b.length) {
    if (b[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i += 1;
      continue;
    }
    // Standalone markers carry no length.
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (i + 4 > b.length) return null;
    const length = be16(b, i + 2);
    if (length < 2) return null;
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (i + 9 > b.length) return null;
      const height = be16(b, i + 5);
      const width = be16(b, i + 7);
      return positive(width, height);
    }
    i += 2 + length;
  }
  return null;
}

function webp(b: Uint8Array): ImageSize | null {
  if (b.length < 30) return null;
  if (String.fromCharCode(...b.subarray(0, 4)) !== "RIFF") return null;
  if (String.fromCharCode(...b.subarray(8, 12)) !== "WEBP") return null;
  const chunk = String.fromCharCode(...b.subarray(12, 16));
  if (chunk === "VP8X") {
    // Canvas size is stored minus one, as 24-bit little-endian at 24 and 27.
    return positive(le24(b, 24) + 1, le24(b, 27) + 1);
  }
  if (chunk === "VP8 ") {
    // Lossy: a 3-byte frame tag, the start code 9d 01 2a, then 14-bit sizes.
    return positive(le16(b, 26) & 0x3fff, le16(b, 28) & 0x3fff);
  }
  if (chunk === "VP8L") {
    if (b.length < 25 || b[20] !== 0x2f) return null;
    const bits = le32(b, 21);
    return positive((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  return null;
}

function bmp(b: Uint8Array): ImageSize | null {
  if (b.length < 26 || b[0] !== 0x42 || b[1] !== 0x4d) return null;
  const width = le32(b, 18);
  const height = le32(b, 22);
  return positive(width, Math.abs(height | 0));
}

const svgNumber = (value: string | undefined): number | null => {
  if (!value) return null;
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*$/i.exec(value);
  return match ? Number(match[1]) : null;
};

function svg(b: Uint8Array): ImageSize | null {
  // A BOM or leading whitespace before `<svg` is common; decode only the head.
  const text = new TextDecoder().decode(b.subarray(0, 16_384));
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return null;
  const attr = (name: string): string | undefined =>
    new RegExp(String.raw`\b${name}\s*=\s*["']([^"']*)["']`, "i").exec(tag)?.[1];
  const width = svgNumber(attr("width"));
  const height = svgNumber(attr("height"));
  if (width !== null && height !== null) return positive(width, height);
  const box = attr("viewBox") ?? attr("viewbox");
  if (!box) return null;
  const parts = box.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4) return null;
  return positive(parts[2]!, parts[3]!);
}

/** Width and height from the bytes' header, or null when it can't be read. */
export function imageDimensions(bytes: Uint8Array): ImageSize | null {
  if (bytes.length < 12) return null;
  return png(bytes) ?? gif(bytes) ?? jpeg(bytes) ?? webp(bytes) ?? bmp(bytes) ?? svg(bytes);
}
