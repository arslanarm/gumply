import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GalleryFiles } from "../src/gallery-files";

let dir: string;
let state: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gumply-gallery-vault-"));
  state = await mkdtemp(join(tmpdir(), "gumply-gallery-cache-"));
  await mkdir(join(dir, "attachments"), { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

describe("gallery dimensions cache (#6iqdzmnp)", () => {
  it("reads a header once, then serves from the state-dir cache", async () => {
    await writeFile(join(dir, "attachments", "a.png"), png(800, 600));
    const first = new GalleryFiles(dir, state);
    expect(await first.metadata(["attachments/a.png"])).toEqual(
      new Map([["attachments/a.png", { width: 800, height: 600, fileModified: expect.any(String) }]]),
    );
    expect(first.reads).toBe(1);

    // A new instance reads the saved cache instead of the file.
    const second = new GalleryFiles(dir, state);
    expect((await second.metadata(["attachments/a.png"])).get("attachments/a.png")?.width).toBe(800);
    expect(second.reads).toBe(0);
  });

  it("re-reads a changed file and leaves missing files out", async () => {
    const file = join(dir, "attachments", "a.png");
    await writeFile(file, png(800, 600));
    const files = new GalleryFiles(dir, state);
    await files.metadata(["attachments/a.png"]);
    const later = new Date(Date.now() + 5_000);
    await writeFile(file, png(320, 240));
    await utimes(file, later, later);

    const entries = await files.metadata(["attachments/a.png", "attachments/gone.png"]);
    expect(entries.get("attachments/a.png")).toMatchObject({ width: 320, height: 240 });
    expect(entries.has("attachments/gone.png")).toBe(false);
    expect(files.reads).toBe(2);
  });

  it("never writes into the vault", async () => {
    await writeFile(join(dir, "attachments", "a.png"), png(10, 10));
    const files = new GalleryFiles(dir, state);
    await files.metadata(["attachments/a.png"]);
    expect(files.stateFile.startsWith(state)).toBe(true);
    expect(files.stateFile.startsWith(dir)).toBe(false);
  });
});
