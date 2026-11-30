import { describe, expect, it } from "vitest";
import { imageDimensions } from "../src/index.js";

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const ascii = (text: string): number[] => [...text].map((char) => char.charCodeAt(0));

describe("image dimensions from the header (#6iqdzmnp)", () => {
  it("reads PNG", () => {
    const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x02, 0xd0, 0, 0, 0x01, 0x2c);
    expect(imageDimensions(png)).toEqual({ width: 720, height: 300 });
  });

  it("reads GIF's little-endian size", () => {
    const gif = bytes(...ascii("GIF89a"), 0x20, 0x03, 0x58, 0x02, 0, 0);
    expect(imageDimensions(gif)).toEqual({ width: 800, height: 600 });
  });

  it("finds a JPEG frame header after other segments", () => {
    const jpeg = bytes(
      0xff, 0xd8,
      // APP0, length 4
      0xff, 0xe0, 0x00, 0x04, 0, 0,
      // SOF0, length 17, precision 8, height 480, width 640
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0, 0, 0,
    );
    expect(imageDimensions(jpeg)).toEqual({ width: 640, height: 480 });
  });

  it("reads WebP VP8X canvas size", () => {
    const webp = bytes(
      ...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii("VP8X"),
      0, 0, 0, 0,
      0, 0, 0, 0,
      0xff, 0x03, 0x00, // width - 1 = 1023
      0x2b, 0x01, 0x00, // height - 1 = 299
    );
    expect(imageDimensions(webp)).toEqual({ width: 1024, height: 300 });
  });

  it("reads WebP lossless (VP8L) 14-bit sizes", () => {
    const width = 321;
    const height = 123;
    const bits = (width - 1) | ((height - 1) << 14);
    const webp = bytes(
      ...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...ascii("VP8L"),
      0, 0, 0, 0, 0x2f,
      bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff,
      0, 0, 0, 0, 0,
    );
    expect(imageDimensions(webp)).toEqual({ width, height });
  });

  it("reads BMP's signed height", () => {
    const bmp = bytes(
      ...ascii("BM"), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x40, 0x01, 0x00, 0x00, // width 320
      0xc8, 0xff, 0xff, 0xff, // height -56
    );
    expect(imageDimensions(bmp)).toEqual({ width: 320, height: 56 });
  });

  it("reads SVG width/height, then viewBox", () => {
    expect(imageDimensions(new TextEncoder().encode('<svg xmlns="x" width="120px" height="80"></svg>'))).toEqual({
      width: 120,
      height: 80,
    });
    expect(imageDimensions(new TextEncoder().encode('<svg viewBox="0 0 64 32"></svg>'))).toEqual({ width: 64, height: 32 });
    expect(imageDimensions(new TextEncoder().encode('<svg width="100%" height="100%" viewBox="0,0,20,10"></svg>'))).toEqual({
      width: 20,
      height: 10,
    });
  });

  it("returns null for unknown or truncated data", () => {
    expect(imageDimensions(bytes(0, 1, 2, 3))).toBeNull();
    expect(imageDimensions(bytes(...ascii("AVIF"), 0, 0, 0, 0, 0, 0, 0, 0))).toBeNull();
    expect(imageDimensions(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBeNull();
  });
});
