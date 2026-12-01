# Pages and blocks

A page is a Markdown file. What you see as blocks (paragraphs, headings, lists, callouts) are ordinary Markdown lines in that file, so the page reads the same in any other editor.

![A page with a heading, a list, a to-do and a callout](../img/page.en.png)

## Create a page

- In the sidebar, choose **New page**.
- To put a page inside another, hover the parent in the sidebar and choose **+**, or drag a page onto it.
- In search (`Ctrl/Cmd+K`), type a title that doesn't exist yet and choose **Create “…”**.
- Type `[[`, then a new title, and choose **Create**. You get a link to the new page.

The page's file name follows its title: "Q1 plan" is `Q1 plan.md`. Renaming the page renames the file, and links to it are updated (see [Links](links-and-graph.md)).

Press `Enter` in the title to start writing the body.

## Write with blocks

Type, and the text becomes blocks as you go:

| Type this at the start of a line | You get |
|---|---|
| `#`, `##`, `###` then a space | a heading |
| `-` then a space | a bullet list |
| `1.` then a space | a numbered list |
| `- [ ]` then a space | a to-do |
| `>` then a space | a toggle (a block that folds) |
| `"` then a space | a quote |
| ```` ``` ```` | a code block |
| `:` and a few letters | an emoji, e.g. `:rocket` |

### The `/` menu

Type `/` to insert any block: headings, lists, to-dos, quotes, callouts (note, tip, warning), toggles, code, Mermaid diagrams, math, tables, emoji, images and files, a whiteboard, a page or board template, a page preview, a database view, and dividers. Keep typing to filter the list, use the arrow keys to choose, and press `Enter`. You can type an item's whole name, spaces and all, such as `/page preview`. `Esc` closes the menu for the rest of that word, so a line like `/api/v1` or `/etc/hosts` is typed as usual.

![The / menu, open under the cursor](../img/slash-menu.en.png)

### Move and change blocks

Hover a block to see its handle (`⋮⋮`) on the left:

- **drag** the handle to move the block;
- **click** it for the block's actions: **Turn into** (another kind of block, or columns), **Duplicate**, **Move up / down**, **Copy link to block**, **Delete**, and more.

With the keyboard: `Ctrl/Cmd+Shift+↑/↓` moves a block up or down, and `Ctrl/Cmd+D` duplicates it.

### Format text

Select text to see the formatting toolbar: bold, italic, strikethrough, code, a link, a highlight, text and background **colours**, and **Turn into**. The usual shortcuts work too (`Ctrl/Cmd+B`, `Ctrl/Cmd+I`).

Colours work on links too, and a coloured link still opens its page. **In Obsidian**, a coloured link works in reading view, but its live preview shows it as plain coloured text that doesn't open. The yellow highlight is the exception: Obsidian keeps a highlighted link working everywhere.

### Spoilers

Select text and press `Ctrl/Cmd+Alt+S` (or choose the eye-off **Spoiler** button in the toolbar) to hide it; a line starting with `/spoiler` makes a closed block spoiler. Click a hidden spoiler to reveal it, and the words show while your cursor is inside it. **A spoiler is a cosmetic hide, not encryption:** the words stay in the plain `.md` file, so search, other apps, and HTML/PDF export and print show them.

### Callouts and toggles

A **callout** is a coloured box with a title, for a note, a tip or a warning. A **toggle** is a block whose contents fold away. In the file they're Obsidian callouts (`> [!note]`), so they show the same in Obsidian. Whether a toggle starts open or closed is set in its block actions; opening one while you read never changes the file.

### Tables, images and files

- **Tables:** `/table`, then type. Hover a table's edge to add or remove rows and columns.
- **Images and files:** drag them onto the page, paste them, or use `/image` and `/file`. Gumply saves them in the vault's `attachments` folder and links them from the page.
- **Image size:** click an image, then drag the handle on either side. It snaps to a quarter, half, three quarters or the full width of the page (hold `Alt` for any width). With the image selected, `Shift+←` and `Shift+→` do the same from the keyboard. The width is saved the way Obsidian writes it (`![[pic.png|300]]`), so the image is the same size there. Move an image like any block, with `⋮⋮`, or drag the image itself.

### Image galleries and carousels

Use `/gallery` for a wall of images or `/carousel` for a horizontal strip. Each is one block: add images with **Add images** (or paste or drag them), reorder with the ‹ › buttons on a tile or slide, and remove with ×. Removing the last image leaves an empty block with its title, ready for more.

A gallery becomes a carousel and back through the block menu (point at a block, `⋮⋮` → **Turn into**); a run of selected image blocks can also become one block, and either block can be turned back into ordinary image blocks. The image lines themselves are kept as written.

In the file, a block is an exact-form callout: `> [!gallery] Title` (or `> [!carousel]`) followed by one ordinary image line per image. Other apps show it as a callout holding the images, and Gumply keeps those bytes until you edit the block. A `[!gallery]` with anything else in its body (a paragraph, a table, a fold marker) stays a normal callout.

### Paste from Word or Google Docs

Paste text copied from Word or Google Docs and its lists stay lists, nested ones too. A title line at the top becomes a heading. For example, a copied "Trip plan" with a bulleted packing list and a numbered list of steps arrives as a heading, a bulleted list and a numbered list, ready to edit.

### Draw on a page

Choose the pen at the bottom of the page (or press `P`), pick a colour and width, and draw anywhere over the text. The eraser removes whole strokes; `Esc` goes back to typing. The drawing is kept beside the note in the vault's `.gumply` folder, so the Markdown itself is untouched, and ink has its own undo while the pen is on. **Export and print leave drawings out in this version.**

The Shapes tool draws rectangles, ellipses, diamonds, triangles, stars, straight lines and arrows in the chosen colour; **Fill** tints a shape with a colour light enough that the text under it stays readable, and Shift keeps boxes square (or snaps a line/arrow to 45°).

Underlines and circles stay on their words when the text moves or is edited.

If you delete underlined words and then undo, the mark stays near its paragraph rather than on the restored words.

## Give a page a look

Hover the title to add an **icon** (an emoji), a **cover** (a vault image, a colour or a gradient) or a **background** tint. They're stored as properties in the page's frontmatter.

**Background** offers the palette colours, eight preset gradients and a custom gradient with two or three colours and an angle. The picker previews the choice on the page; **Apply** saves it and **Cancel** leaves the page as it was. Backgrounds are a soft wash under the content, so text, links, callouts and code stay readable in both themes. **Export as HTML** includes the background by default; **Export as PDF** leaves it out unless you tick **Include the page background**.

## Delete and restore

- Delete a page from its **⋯** menu. It goes to the **Trash**, with an **Undo** button for a few seconds.
- A page with unsaved changes is never deleted until it is saved: if saving fails, Gumply keeps the page and says so, so nothing you typed is lost.
- A page with sub-pages asks first.
- **Trash** at the bottom of the sidebar lists what you deleted. **Restore** puts a page back where it was; **Delete forever** removes it and its [version history](version-history.md).
- If that name is taken now, the page comes back as **Ideas 2**, and a message says **Restored “Ideas” as “Ideas 2”: that name was taken.** If the folder it was in is gone too, it goes to the top level and the message says so. Both messages have **Open**, which takes you to the restored page. A plain restore shows the usual **Restored “…”** message, without **Open**.

## Good to know

- Gumply saves as you type. `Ctrl/Cmd+S` saves at once.
- If another app changed the page while you were typing, Gumply doesn't overwrite it. It shows **This page changed on disk.**, with **Reload** (take theirs) and **Keep mine** (save yours and keep a backup of theirs). Either way, both versions are in the page's [history](version-history.md).
- A note without frontmatter stays without it. Gumply adds frontmatter only for something that needs it, like an icon or tags.
