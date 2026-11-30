import { describe, expect, it } from "vitest";
import { GALLERY_LIMIT_MAX, GALLERY_PAGE_LIMIT, queryGallery, type GallerySource } from "../src/index.js";

const page = (id: string, updated: string, tags: string[] = []) => ({ id, title: id, updated, tags });

describe("gallery ranking (#6iqdzmnp)", () => {
  it("keeps one tile per image and lists its pages newest first", () => {
    const sources: GallerySource[] = [
      { path: "att/a.png", pages: [page("Old", "2026-01-01T00:00:00.000Z")] },
      { path: "att/a.png", pages: [page("New", "2026-03-01T00:00:00.000Z")] },
      { path: "att/a.png", pages: [page("New", "2026-03-01T00:00:00.000Z")] },
    ];
    const { items } = queryGallery(sources);
    expect(items).toHaveLength(1);
    expect(items[0]!.pages.map((entry) => entry.id)).toEqual(["New", "Old"]);
    expect(items[0]!.pageCount).toBe(2);
    expect(queryGallery(sources).total).toBe(1);
  });

  it("caps the pages list but not the count", () => {
    const sources: GallerySource[] = [
      {
        path: "att/a.png",
        pages: Array.from({ length: GALLERY_PAGE_LIMIT + 5 }, (_, i) =>
          page(`P${String(i).padStart(2, "0")}`, `2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`),
        ),
      },
    ];
    const item = queryGallery(sources).items[0]!;
    expect(item.pages).toHaveLength(GALLERY_PAGE_LIMIT);
    expect(item.pageCount).toBe(GALLERY_PAGE_LIMIT + 5);
  });

  it("sorts by newest page by default, and by newest file on request", () => {
    const sources: GallerySource[] = [
      {
        path: "att/old-page-new-file.png",
        pages: [page("Old", "2026-01-01T00:00:00.000Z")],
        fileModified: "2026-05-01T00:00:00.000Z",
      },
      {
        path: "att/new-page-old-file.png",
        pages: [page("New", "2026-04-01T00:00:00.000Z")],
        fileModified: "2026-02-01T00:00:00.000Z",
      },
    ];
    expect(queryGallery(sources).items.map((item) => item.path)).toEqual([
      "att/new-page-old-file.png",
      "att/old-page-new-file.png",
    ]);
    expect(queryGallery(sources, { sort: "file" }).items.map((item) => item.path)).toEqual([
      "att/old-page-new-file.png",
      "att/new-page-old-file.png",
    ]);
  });

  it("filters by page title or file name, with accents folded", () => {
    const sources: GallerySource[] = [
      { path: "att/beach.png", pages: [page("Holiday", "2026-01-01T00:00:00.000Z")] },
      { path: "att/Café.png", pages: [page("Recipes", "2026-01-02T00:00:00.000Z")] },
    ];
    expect(queryGallery(sources, { q: "holi" }).items.map((item) => item.path)).toEqual(["att/beach.png"]);
    expect(queryGallery(sources, { q: "cafe" }).items.map((item) => item.path)).toEqual(["att/Café.png"]);
    expect(queryGallery(sources, { q: "beach" }).items.map((item) => item.path)).toEqual(["att/beach.png"]);
    expect(queryGallery(sources, { q: "nothing" }).items).toEqual([]);
  });

  it("filters by folder and tag of the using pages", () => {
    const sources: GallerySource[] = [
      { path: "att/in.png", pages: [{ ...page("Trips/Alps", "2026-01-01T00:00:00.000Z"), tags: ["travel"] }] },
      { path: "att/out.png", pages: [page("Work/Plan", "2026-01-02T00:00:00.000Z", ["work"])] },
    ];
    expect(queryGallery(sources, { folder: "Trips" }).items.map((item) => item.path)).toEqual(["att/in.png"]);
    // A prefix is not a folder match ("Trip" is not "Trips").
    expect(queryGallery(sources, { folder: "Trip" }).items).toEqual([]);
    expect(queryGallery(sources, { tag: "#TRAVEL" }).items.map((item) => item.path)).toEqual(["att/in.png"]);
  });

  it("pages with an opaque cursor and reports the next one", () => {
    const sources: GallerySource[] = Array.from({ length: 5 }, (_, i) => ({
      path: `att/${i}.png`,
      pages: [page(`P${i}`, `2026-01-0${5 - i}T00:00:00.000Z`)],
    }));
    const first = queryGallery(sources, { limit: 2 });
    expect(first.items.map((item) => item.path)).toEqual(["att/0.png", "att/1.png"]);
    const second = queryGallery(sources, { limit: 2, cursor: first.nextCursor });
    expect(second.items.map((item) => item.path)).toEqual(["att/2.png", "att/3.png"]);
    const last = queryGallery(sources, { limit: 2, cursor: second.nextCursor });
    expect(last.items.map((item) => item.path)).toEqual(["att/4.png"]);
    expect(last.nextCursor).toBeUndefined();
    // `total` counts everything the filters match, the same on every page.
    expect([first.total, second.total, last.total]).toEqual([5, 5, 5]);
    // A bad cursor starts over, and the limit is capped.
    expect(queryGallery(sources, { cursor: "nope", limit: 1 }).items[0]!.path).toBe("att/0.png");
    expect(queryGallery(sources, { limit: GALLERY_LIMIT_MAX + 10 }).items).toHaveLength(5);
  });

  it("carries the version in the cursor and restarts at the top when it moves", () => {
    const sources: GallerySource[] = Array.from({ length: 4 }, (_, i) => ({
      path: `att/${i}.png`,
      pages: [page(`P${i}`, `2026-01-0${4 - i}T00:00:00.000Z`)],
    }));
    const first = queryGallery(sources, { limit: 2, version: "v1" });
    expect(first.nextCursor).toBe("v1.2");
    const next = queryGallery(sources, { limit: 2, cursor: first.nextCursor, version: "v1" });
    expect(next.items.map((item) => item.path)).toEqual(["att/2.png", "att/3.png"]);
    // A vault change moved the version: the old offset is meaningless, start over.
    const restarted = queryGallery(sources, { limit: 2, cursor: first.nextCursor, version: "v2" });
    expect(restarted.items.map((item) => item.path)).toEqual(first.items.map((item) => item.path));
  });
});
