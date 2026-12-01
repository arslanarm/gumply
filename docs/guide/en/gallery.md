# Gallery

The Gallery shows every image from your pages as one wall, like a Pinterest board. Open it from **Gallery** in the sidebar, or type `> gallery` in the command palette (Cmd/Ctrl+K).

- **One tile per image.** An image used on several pages appears once; hover it (or focus it) to see the page it came from and how many pages use it. Page covers count too.
- **Open the page:** click a tile. Gumply opens the page and scrolls to the image, even when it sits inside a collapsed toggle or a column. Choose **Open image** (the arrow on the tile, or press `O` while a tile is focused) to see it large in the in-app viewer.
- **Filter:** search by page title or file name, narrow to a folder or a tag, and sort by the newest page or the newest file. The filters stay in the address, so a filtered gallery can be bookmarked or reloaded.
- **Keyboard:** arrow keys move between tiles, Home and End jump to the ends, Enter opens the page and `O` opens the image.
- **Which images:** images embedded in a page (`![[photo.png]]` or `![](…)`) or set as its cover. Board images are not included in this version, and images that no page uses do not show up.
- **Live:** the wall updates itself when a page changes, or when an image is added or removed; there is nothing to reload.

## Image viewer

**Open image** (or a double-click on an image in a page — a block image or a small inline one — or **Open image** in its right-click menu) opens the viewer over the app instead of handing the file to your system image app. In a page, a single click on a gallery tile or a carousel slide selects that whole block, a double-click on the image opens the viewer at it, and the arrow keys from the text next to the block select the block too.

- The image fits the window. Zoom with the mouse wheel, `+` and `-`; `0` fits it again, and you can drag to pan while zoomed.
- `←` and `→` move between images: the Gallery's current filtered order, or the open page's images in document order.
- **Esc** or a click on the backdrop closes it and puts focus back where it was. The caption shows the file name.
- **Open in system app** opens the file the old way; **Go to page** (from the Gallery) opens the page at that image.
- Only images open here: links to other files still go to the system app, and the viewer never changes the vault.

Gumply shows the original files and never resizes or copies them, so very large photos load as they are. Only the images near the screen decode.
