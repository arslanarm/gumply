import { describe, expect, it } from "vitest";
import type { GalleryItem } from "@gumply/core";
import {
  fileNameFromSrc,
  galleryViewerImages,
  isImagePath,
  sameImageSrc,
  stepImageIndex,
} from "../src/lib/image-viewer";

const item = (path: string, pages: GalleryItem["pages"] = []): GalleryItem => ({
  path,
  width: null,
  height: null,
  pages,
  pageCount: pages.length,
  fileModified: null,
});

/** #tefrwj7j: the viewer's next/previous order, and the Gallery's tile order. */
describe("image viewer order", () => {
  it("steps forward and back, wrapping at both ends", () => {
    expect(stepImageIndex(0, 1, 3)).toBe(1);
    expect(stepImageIndex(1, 1, 3)).toBe(2);
    expect(stepImageIndex(2, 1, 3)).toBe(0);
    expect(stepImageIndex(0, -1, 3)).toBe(2);
    expect(stepImageIndex(2, -1, 3)).toBe(1);
  });

  it("stays on the only image, and is 0 with none", () => {
    expect(stepImageIndex(0, 1, 1)).toBe(0);
    expect(stepImageIndex(0, -1, 1)).toBe(0);
    expect(stepImageIndex(4, 1, 0)).toBe(0);
    expect(stepImageIndex(-3, 1, 2)).toBe(1);
  });

  it("keeps the Gallery's filtered order and names each image by its file", () => {
    const images = galleryViewerImages(
      [item("att/one.svg", [{ id: "Trips", title: "Trips", updated: "2026-01-01T00:00:00.000Z" }]), item("att/two.png"), item("café.jpg")],
      (path) => `/api/files/${encodeURI(path)}`,
    );
    expect(images.map((image) => image.name)).toEqual(["one.svg", "two.png", "café.jpg"]);
    expect(images.map((image) => image.src)).toEqual([
      "/api/files/att/one.svg",
      "/api/files/att/two.png",
      "/api/files/caf%C3%A9.jpg",
    ]);
    expect(images.map((image) => image.path)).toEqual(["att/one.svg", "att/two.png", "café.jpg"]);
    expect(images[0]!.page).toEqual({ id: "Trips", title: "Trips" });
    expect(images[1]!.page).toBeUndefined();
  });
});

describe("image viewer paths", () => {
  it("recognises image files (with a query or hash) and leaves other files alone", () => {
    expect(isImagePath("att/photo.PNG")).toBe(true);
    expect(isImagePath("att/pic.jpeg?raw=1")).toBe(true);
    expect(isImagePath("att/drawing.svg#x")).toBe(true);
    expect(isImagePath("att/report.pdf")).toBe(false);
    expect(isImagePath("att/notes.md")).toBe(false);
  });

  it("takes the decoded file name from a URL or path", () => {
    expect(fileNameFromSrc("/api/files/att/my%20photo.png")).toBe("my photo.png");
    expect(fileNameFromSrc("https://example.test/a/b.png?w=2")).toBe("b.png");
    expect(fileNameFromSrc("plain.png")).toBe("plain.png");
  });

  it("matches a written src with the absolute src a context menu reports", () => {
    expect(sameImageSrc("/api/files/att/a.png", "http://localhost/api/files/att/a.png")).toBe(true);
    expect(sameImageSrc("https://example.test/a.png", "https://example.test/a.png")).toBe(true);
    expect(sameImageSrc("/api/files/att/a.png", "http://localhost/api/files/att/b.png")).toBe(false);
  });
});
