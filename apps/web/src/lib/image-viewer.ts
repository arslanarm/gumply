/**
 * #tefrwj7j: the in-app image viewer's data. One overlay shows a list of
 * images; the Gallery hands it the currently filtered tile order, a page its
 * image blocks in document order. These helpers keep that order pure and
 * tested apart from the DOM.
 */
import type { GalleryItem, PageId } from "@gumply/core";

/** One image the viewer can show. `path`/`page` come from the Gallery. */
export interface ViewerImage {
  /** The URL to load (the API file URL for vault files, or an external URL). */
  src: string;
  /** The caption: the file name. */
  name: string;
  /** The vault path, when the image is a vault file (the Gallery's order). */
  path?: string;
  /** The page the image came from (only the Gallery knows one). */
  page?: { id: PageId; title: string };
}

const IMAGE_EXTENSION = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i;

/** Whether a vault path (or URL) names an image the viewer can show. */
export function isImagePath(path: string): boolean {
  const clean = path.split(/[?#]/)[0] ?? path;
  return IMAGE_EXTENSION.test(clean);
}

/**
 * Whether two image sources name the same file. A context menu hands back the
 * absolute `img.src`, while the page's images are their written `src`
 * attributes (`/api/files/…`), so both sides are resolved first.
 */
export function sameImageSrc(a: string, b: string): boolean {
  const base = typeof window !== "undefined" ? window.location.href : "http://localhost/";
  try {
    return new URL(a, base).href === new URL(b, base).href;
  } catch {
    return a === b;
  }
}

/** The file name a URL or path ends with, decoded when possible. */
export function fileNameFromSrc(src: string): string {
  const clean = src.split(/[?#]/)[0] ?? src;
  const name = clean.slice(clean.lastIndexOf("/") + 1);
  if (!name) return clean;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * The index `delta` steps away, wrapping around both ends. With one image it
 * stays put; with none it is 0.
 */
export function stepImageIndex(current: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  const at = Math.min(Math.max(current, 0), count - 1);
  return ((at + delta) % count + count) % count;
}

/** The Gallery's filtered tile order, as viewer images. */
export function galleryViewerImages(
  items: readonly GalleryItem[],
  toUrl: (path: string) => string,
): ViewerImage[] {
  return items.map((item) => ({
    src: toUrl(item.path),
    name: fileNameFromSrc(item.path),
    path: item.path,
    ...(item.pages[0] ? { page: { id: item.pages[0].id, title: item.pages[0].title } } : {}),
  }));
}

/**
 * The page editor's images, in document order: block images and inline images
 * (`word ![icon](x.png) word`). An embedded page's own images belong to that
 * page, not this one, so they are left out.
 */
export function pageViewerImages(root: ParentNode | null | undefined): ViewerImage[] {
  if (!root) return [];
  const images: ViewerImage[] = [];
  const galleries = new Set<Element>();
  const push = (img: HTMLImageElement) => {
    const src = img.getAttribute("src");
    if (src) images.push({ src, name: fileNameFromSrc(src) });
  };
  for (const img of root.querySelectorAll<HTMLImageElement>(
    '[data-testid="image-block-img"], [data-testid="inline-image"], [data-testid="gallery-block-tile"] img',
  )) {
    if (img.closest('[data-testid="page-embed"]')) continue;
    const gallery = img.closest('[data-testid="image-gallery"]');
    if (!gallery) {
      push(img);
      continue;
    }
    // A gallery's tiles are laid out column by column; its viewer order is the block's own
    // document order (`data-image-index`), inserted where the gallery sits.
    if (galleries.has(gallery)) continue;
    galleries.add(gallery);
    const tiles = [...gallery.querySelectorAll<HTMLElement>('[data-testid="gallery-block-tile"]')].sort(
      (a, b) => Number(a.dataset.imageIndex) - Number(b.dataset.imageIndex),
    );
    for (const tile of tiles) {
      const tileImage = tile.querySelector("img");
      if (tileImage) push(tileImage);
    }
  }
  return images;
}
