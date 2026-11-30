import { describe, expect, it } from "vitest";
import { GALLERY_HASH, GRAPH_HASH, galleryHash, galleryRouteFromHash, imageFromHash, isGalleryHash, isGraphHash, pageHash, pageIdFromHash } from "../src/lib/routing.js";

describe("pageHash", () => {
  it("keeps root and nested ids readable", () => {
    expect(pageHash("gumply")).toBe("#/gumply");
    expect(pageHash("projects/gumply")).toBe("#/projects/gumply");
  });

  it("encodes segments without breaking the separator", () => {
    expect(pageHash("my page")).toBe("#/my%20page");
    expect(pageHash("proj ects/gump ly")).toBe("#/proj%20ects/gump%20ly");
  });
});

describe("pageIdFromHash", () => {
  it("round-trips ids", () => {
    for (const id of ["gumply", "projects/gumply", "notes/2026/ideas"]) {
      expect(pageIdFromHash(pageHash(id))).toBe(id);
    }
  });

  it("returns null when no page is open", () => {
    expect(pageIdFromHash("")).toBeNull();
    expect(pageIdFromHash("#/")).toBeNull();
    expect(pageIdFromHash("#")).toBeNull();
  });

  it("rejects unsafe or malformed ids", () => {
    expect(pageIdFromHash("#/../secret")).toBeNull();
    expect(pageIdFromHash("#/a/../b")).toBeNull();
    expect(pageIdFromHash("#/a//b")).toBeNull();
    expect(pageIdFromHash("#/%E0%A4%A")).toBeNull();
  });
});

describe("graph route", () => {
  it("lives outside the page-id namespace", () => {
    expect(GRAPH_HASH).toBe("#graph");
    expect(isGraphHash("#graph")).toBe(true);
    expect(pageIdFromHash("#graph")).toBeNull();
  });

  it("does not shadow a page called Graph", () => {
    expect(isGraphHash("#/graph")).toBe(false);
    expect(pageIdFromHash("#/graph")).toBe("graph");
  });
});

describe("gallery route and image target (#6iqdzmnp)", () => {
  it("lives outside the page-id namespace, like the graph", () => {
    expect(GALLERY_HASH).toBe("#gallery");
    expect(isGalleryHash("#gallery")).toBe(true);
    expect(pageIdFromHash("#gallery")).toBeNull();
    expect(isGalleryHash("#/gallery")).toBe(false);
    expect(pageIdFromHash("#/gallery")).toBe("gallery");
  });

  it("opens a page at an image with ?image=, still yielding the page id", () => {
    const hash = pageHash("Trips/Alps", { image: "attachments/a.png" });
    expect(hash).toBe("#/Trips/Alps?image=attachments%2Fa.png");
    expect(pageIdFromHash(hash)).toBe("Trips/Alps");
    expect(imageFromHash(hash)).toBe("attachments/a.png");
    expect(imageFromHash("#/Trips/Alps")).toBeNull();
  });
});

describe("gallery filters in the hash (#6iqdzmnp)", () => {
  it("round-trips q, folder, tag and sort", () => {
    const route = { q: "alps", folder: "Trips", tag: "travel", sort: "file" as const };
    expect(galleryHash(route)).toBe("#gallery?q=alps&folder=Trips&tag=travel&sort=file");
    expect(galleryRouteFromHash(galleryHash(route))).toEqual(route);
    expect(galleryHash({})).toBe("#gallery");
    expect(galleryRouteFromHash("#gallery")).toEqual({ q: "", folder: "", tag: "", sort: "page" });
    expect(isGalleryHash("#gallery?q=x")).toBe(true);
  });
});
