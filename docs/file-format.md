# Gumply's file format (v1)

Your notes are plain files in a folder you choose (your *vault*). You can read and edit them without Gumply, back them up, sync them, or open them in another app. This page lists every file Gumply reads or writes in a vault, what it writes into each, and what it promises never to touch.

## The promises

- **Plain files you own.** Pages are Markdown, boards are JSON Canvas, database views are Obsidian Bases YAML.
- **A save never changes what you didn't touch.** Lines, properties, comments, list markers, line breaks and escapes you didn't edit stay exactly as they were.
- **Obsidian vaults open as they are.** Gumply reads Obsidian's formats; opening a vault in Gumply doesn't convert it.
- **Gumply's own data lives in hidden folders** (`.gumply/`, `.trash/`) and hidden temporary names, never inside your pages.

## Your files

### What appears in the sidebar

- `*.md` files are pages, `*.canvas` files are boards, `*.base` files are database views, and folders are folders.
- **Hidden from the sidebar:** anything whose name starts with a dot (`.gumply/`, `.trash/`, `.obsidian/`, `.git/`…), `node_modules`, the `attachments/` folder at the top of the vault, and symbolic links.
- **Sub-pages:** the page `Plan` is `Plan.md`, and its sub-pages live in the folder `Plan/` next to it. A folder without a page of the same name next to it is shown as a plain folder; looking at it never writes anything.

### File names

- A page's file name is its title. These characters can't be in a file name and become spaces: `\ / : * ? " < > | # ^ [ ]`. Spaces are collapsed, leading dots and trailing dots or spaces are removed, and names are kept under 120 characters. Upper and lower case are kept.
- Two pages with the same name in one folder become `Name`, `Name 2`, `Name 3`… (ignoring case).
- Renaming a page renames its file and its sub-page folder, and updates links to it in your other pages.

### Pages (`.md`)

**Text:** UTF-8. Gumply keeps your file's line endings (Windows or Unix), a byte-order mark if there is one, and whether the file ends with a newline.

**Properties (frontmatter):**

- Gumply's own keys are `title`, `icon`, `tags`, `created` and `updated` (dates like `2026-11-23T10:15:00.000Z`). A new page gets them.
- **Gumply never adds `created`, `updated` or `title` to a note that doesn't have them.** (`title` is the one exception, and only when the title can't be a file name, for example because it contains `/`.) A note without a properties block keeps none until you add a property, a tag or an icon.
- Your other keys are *properties*, with the same types as Obsidian (text, list, number, checkbox, date, date and time, tags, aliases).
- Changing one property rewrites only that property's lines. Comments, the order of keys, quotes and keys Gumply doesn't know stay as written.
- `aliases` is read and never written by Gumply.
- **Page look:**
  - `cover:` is an image in the vault (`"[[path/image.png]]"`), `color:<name>`, `gradient:<name>`, a web address, or `none`;
  - `cover-position:` is 0–100;
  - `background:` is a colour name (gray, red, orange, yellow, green, cyan, blue, purple, pink), a preset gradient `gradient:<name>` (sunrise, ocean, forest, dusk, peach, slate, aurora, meadow), or a custom gradient `gradient:<angle>,#rrggbb,#rrggbb[,#rrggbb]` (2–3 stops, angle 0–360). The reader accepts any-case `#rgb`/`#rrggbb` stops; Gumply writes lowercase `#rrggbb`. A gradient is drawn as a soft wash over the page. An unknown value means no background and is never rewritten (format v1.5, D50).
  - The Banners plugin's `banner`, `banner_y` and `banner_icon` are read and never changed.
- **`gumply-web:`** (v1.7) makes the page a *website page*: an `https://` address on a public host, shown instead of the page body. Obsidian and older Gumply versions show it as an ordinary property. Any other value is a normal property.

**Text in a page.** Gumply reads and writes standard Markdown plus these forms. A block you didn't change is written back exactly as it was.

| What | In the file |
|---|---|
| Link to a page | `[[Page]]`, `[[Page\|shown text]]`, `[[Page#Heading]]`. When two pages share a name: `[[Folder/Page\|Page]]` |
| Link to a block | `[[Page#^a1b2c3]]`, with ` ^a1b2c3` written after the block it points to |
| Markdown link to a page | `[text](Note.md)` is read as a link too (Gumply itself writes `[[ ]]`): next to the note first, then from the vault root. Renaming or moving the page updates its path and keeps how it's written. A path to a page that doesn't exist isn't shown as a page to create |
| Not a link | `\[[text]]`, `\[text](url)` |
| Embedded page, section, board, view | `![[Page]]`, `![[Page#Heading]]`, `![[Board.canvas\|480]]` (height in pixels), `![[Tasks.base#View]]` |
| Image, file | `![pic](attachments/pic.png)`, `[report.pdf](attachments/report.pdf)`, relative to the page's own folder (`../attachments/pic.png` one level down); spaces written as `%20`. Obsidian's `![[pic.png]]` is read and kept |
| Callout | `> [!tip] Title` and `> text` lines |
| Toggle | `> [!note]- Title` (starts closed) or `> [!note]+ Title` (starts open) |
| Text colour | `<span style="color: var(--color-red);">text</span>`; a custom colour is `<span style="color: #rrggbb;">text</span>` (lowercase), and stays the same in light and dark themes |
| Background colour | `<span style="background-color: rgba(var(--color-red-rgb), 0.2);">text</span>`; a custom colour is `<span style="background-color: rgba(r, g, b, 0.2);">text</span>` |
| Highlight | `==text==` |
| Spoiler | `\|\|hidden text\|\|` (an inline pair of pipes around the words; a literal pair in plain text stays text; inside a table cell Gumply writes the pipes escaped) |
| Columns | `:::: {.columns}`, then each column as `::: {.column}` … `:::`, then `::::` |
| Web page | `<iframe src="https://example.com" width="100%" height="400"></iframe>` — one line, at the page's top level or directly in a column |
| Gallery block | `> [!gallery] Title` and one ordinary image line (`> ![[pic.png]]` or `> ![Caption](attachments/pic.png)`) per image |
| Carousel block | `> [!carousel] Title` with the same image lines |
| Math | `$x^2$` inline, or a `$$` … `$$` block |
| Diagram | a ```` ```mermaid ```` code block |
| To-do | `- [ ] task`, `- [x] done` |
| Table | a pipe table (`\| a \| b \|`) |
| Empty lines | each empty line you leave is one extra blank line; `&nbsp;` only where Markdown can't hold a blank line (the very top, between two lists) |

A coloured link keeps its link: a Markdown link's colour goes inside its text (`[<span style="color: var(--color-red);">label</span>](Note.md)`), a wiki link's colour around it (`<span style="color: var(--color-red);">[[Page]]</span>`). Images, math and file cards don't take colour. A span that wraps other formatting (a file from another app) is kept as written.

**Web pages** (v1.7) are a raw `<iframe>` line. Only that exact form counts: one element on one line, with a quoted `src`, no `srcdoc`, at the top level of the page or directly inside a column. Gumply shows the site inside the page; the line's other attributes (`sandbox`, `allow`, `name`…) are kept and ignored, because Gumply applies its own. It shows only `https://` addresses on public hosts, and offers "Open in browser" when a site refuses to be framed or the address isn't allowed. A new embed is written as `<iframe src="URL" width="100%" height="400"></iframe>`; resizing rewrites only its `height`; an embed you don't touch keeps its bytes. Anything else (a nested line, a `srcdoc`, two elements) stays a raw HTML block, exactly as written. Older Gumply versions and GitHub show the raw line or nothing; Obsidian shows the frame.

**Gallery and carousel blocks** are exactly that form: a callout whose type is `gallery` or `carousel` (lower case, no `-`/`+`), at the top level of the page or directly inside a column, with nothing in the body but blank lines and ordinary image lines. Anything else — a paragraph, a table, a nested callout, a capitalised type — stays a normal callout, exactly as written. Other apps show the same bytes as a callout holding the images, so every image still appears; Gumply itself keeps the block's text unchanged until you edit it.

### Boards (`.canvas`)

- **The open JSON Canvas format** (Obsidian's canvas). Cards, files, links, frames and arrows are standard canvas objects.
- **Gumply's extras are extra keys** that other canvas apps keep:
  - `"gumply": {"kind": "sticky" | "text" | "shape" | "ink", …}` on a text card (a shape's `shape`, a drawing's `points`);
  - a top-level `"gumply"` with the board's `icon` and `tags`.
- A text card without a `gumply` key is shown as an ordinary Obsidian card.
- Keys Gumply doesn't know are kept. Moving one card rewrites only that card's numbers.
- **Drawing order is Obsidian's:** frames (`group`) at the back, larger behind smaller, then every arrow and its label, then the other cards in array order. Frames of the same size keep their array order. A card listed before a frame still shows over it.

### Database views (`.base`)

- **Obsidian Bases YAML.** Table, cards, list and Kanban are Obsidian's own layouts. Calendar (`type: calendar` with `dateProperty`, default `file.ctime`, and an optional `endDateProperty`) is Gumply's; Obsidian keeps it but doesn't show it.
- Editing a view changes only that part of the YAML; comments and order stay. A key Gumply adds goes where Obsidian 1.14 puts it (`gumply`, `filters`, `formulas`, `properties`, `summaries`, `views`); a file's existing keys are never moved.
- **A database can own its rows folder.** Next to `Team.base` sits `Team/`, and the file says so with `gumply: {rows: "Team"}` plus `filters: {and: ["file.folder == \"Team\""]}`. The table lists the pages directly in that folder; `showRows: true` in the same `gumply:` block also shows them in the sidebar. Renaming or moving the database moves the folder and updates both lines. A new row's file carries `created` and `updated`; it gets `title:` only when the file name can't hold the title, and no empty `tags: []`.
- **Select and Multi-select options** live in the view's `properties` settings: `properties.<id>.gumplyType: select` (or `multiselect`) and `gumplyOptions` (a list of `{value, color}`, colours gray, brown, orange, yellow, green, blue, purple, pink, red). The rows themselves hold plain text or a list, so Obsidian's filters and sorts work on them.

### Images and files

- Saved in the vault's `attachments/` folder, under a cleaned-up name (`My photo.PNG` → `My-photo.png`; a clash gets `-1`, `-2`…), up to 25 MB each.
- Files from a Notion import go in `attachments/Notion import`.
- **An image's width** is Obsidian's: `![[pic.png|300]]`, or `![Caption|300](attachments/pic.png)` (the width ends the caption), in pixels. `|300x200` is read and kept as written until you resize the image, which writes the width alone (`|N`). Resizing an image writes only its width; an image you don't resize keeps its text exactly. A caption that ends in `|` and a number reads as a width, as in Obsidian.

## Gumply's own files

All of these are hidden, and none of them are your notes. When Gumply replaces one of these files (or one of your pages), it writes a temporary file first and then puts it in place, so a crash never leaves a half-written file. New files are created without overwriting anything, and logs are only ever added to.

| Path | What it is | Can you delete it? |
|---|---|---|
| `.gumply/history/<page>/` | Earlier versions of each page, board and database view, as exact copies of the file, plus `index.jsonl` (when, who, why). Old versions are thinned automatically: all of the last day, one an hour for a week, one a day for 90 days (very large versions, over 5 MB: one a day, at most 10), within max(200 MB, half the vault). Versions you keep are never thinned. | Yes. You only lose the versions. |
| `.gumply/history/<page>/ink/` | Earlier versions of a page's pen drawings (`.gumply/ink/<page>.json`), kept when a save replaces the drawings with fewer strokes or erases them, plus `index.jsonl`. They are thinned with the page's own versions. They follow the page when it is renamed, moved, trashed or restored. | Yes. You only lose the drawings' versions. |
| `.trash/<id>/` | Deleted pages, boards and folders, with `meta.json` (what was deleted, when). Restore moves them back. | Yes (or use Empty trash). |
| `.gumply/conflicts/` | When you choose **Keep mine**, the other program's version is kept here, byte for byte, named after the page (`Заметки-<time>.md`, `Map-<time>.canvas`). It's also in the page's history. | Yes. |
| `.gumply/mcp.json` | AI app access for this vault: `{"enabled": true, "access": "read"}` (`read`, `append` or `edit`). Missing means read-only. | Yes. AI apps go back to read-only. |
| `.gumply/mcp-log.jsonl` (+ `.1`, `.2`) | One line per change an AI app made: when, which tool, which page, the before and after versions, and which app. No note text. Rotated at 5 MB. | Yes. |
| `.gumply/delete-log.jsonl` | One line per Trash action: when, the page or folder's path, its Trash entry id, and where it came from (sidebar, header/menu, palette, keyboard, MCP, conflict-copy or database; anything else is `api`). Old lines are trimmed, keeping the last 1000 (at most 256 KB). | Yes. You only lose the record of what was deleted. |
| `.gumply/types.json` | Property types, when the vault has no `.obsidian/` folder. | Yes. Types are guessed from values again. |
| `.gumply/graph.json` | Graph colour groups and filters, plus `forces: {center, repel, linkStrength, linkDistance}` (the Forces sliders: each a multiplier on Gumply's own force, 1 = unchanged; ranges 0–2, 0–3, 0–2 and 0.25–4; Obsidian's force values aren't read), and `weightless: true|false` (the **Weightless** switch, off by default). Each is written once it changes, or when it's already in the file; saving keeps any settings Gumply doesn't know, and a damaged file is moved aside as `graph.json.invalid-<time>`. | Yes. |
| `.gumply/sync-dismissed.json` | Pages you marked **Not a copy**. | Yes. They may be flagged again. |
| `.gumply/demo-seeded.json` | Remembers that the demo pages were added once. | Yes. |
| `.gumply/import/` | A Notion import while it's running. Removed when it ends. | Yes, when no import is running. |
| `.gumply/rename-pending.json` | A rename whose links are still being updated (D47). Renaming a page moves its file at once and then updates the links to it in other pages a few at a time; this file lists that work (`{"version": 1, "renames": [{oldId, newId, oldTitle, newTitle, instance, startedAt}]}`), written right after the move and removed when the links are done. If the app stops before then, it finishes the rename at its next start. `instance` is the device that started it (an id kept in that app's own data, never in the vault): on a synced vault only that device finishes a recent one, and after 7 days any device may. A file this version can't read is left as it is. | Yes. Links not yet updated then stay as they are (`[[Old title]]`). |
| `.~gumply-….tmp` | A save in progress. Left over only if the app stopped mid-save; Gumply removes its own leftovers after a day, and never other programs' files. | Yes. |

Gumply never writes your sync tool's settings (such as `.stignore`). Settings → Version history shows the lines to add, so each device keeps its own history.

**Live editing's shared state is not in the vault either.** While a page is open live, its shared Yjs state is kept in the app's own data (`<fileId>.ydoc`) and sent to your other devices; the page itself is saved as plain `.md` from its `prosemirror` part only. Besides that part, the state has one more root, `gumply-moves` (#u6nptk5q): a map from a device's Yjs client id to `{"v": 1, "moves": [["<copy id>", "<original id>"], …]}`, the latest 32 list items that device moved (Tab, Shift+Tab), by Yjs id only, never text. At most 16 devices' entries are kept. A version that doesn't know it keeps and forwards it unchanged; an entry with another `v`, or one that can't be read, is ignored (logged as `live_moves_ignored:<reason>`), and an item moved on both devices may then show twice.

**What a device typed live and the session hasn't stored yet** is kept in the app's own data too (`<fileId>.outbox`): `{"version": 1, "entries": [{"id", "sessionId", "frame"}, …]}`, each `frame` the encrypted update exactly as it was sent (base64), never text in the clear. An entry may also carry `"full": true` (a resume's whole session state) and, since #5tuxvscu, `"saved": true`: after that session stopped on this device, its page file was found to be exactly the text the editor wrote from the session (the hash it reported on leaving), so the entry's text is in the file. When the page next opens in another session, an earlier session whose entries are all `saved` is dropped; any other earlier session is kept as a conflict copy beside the page, never dropped (logged as `live_earlier_kept:<n>`, or `live_earlier_held:<n>:<code>` when it can't be). Both fields are optional: a version that doesn't know them ignores them, and drops an earlier session's entries as it always did.

**A page committed from a live session says which session state it is (#2cfkvgw7).** This is in Gumply Sync's commits, which are encrypted on the server, never in the vault. When a device leaves a live page and its file is still exactly the text the session wrote (properties aside), its next commit of that page carries `live: {"v": 1, "room": "<session id>", "sv": "<Yjs state vector, base64>", "text": "<SHA-256 of the page text>"}` on the page's entry. No text. Another device that kept the page open uses it only to tell that version is an earlier state of its own session, so no conflict copy is made of it. A version without it, or with another `v` (logged as `live_stamp_ignored:<reason>`), is merged or kept as a conflict copy as before. Versions that don't know the field ignore it.

No window positions, recent vaults, font or startup page are stored in the vault: those are settings of the app on each computer. **Graph pins are per-browser too** (kept in the browser's own storage, per vault), so they don't travel with the vault; only the graph's groups, filters and forces are in `.gumply/graph.json`.

## Obsidian's settings

- **Read:**
  - `.obsidian/templates.json` (templates folder, date and time formats);
  - `.obsidian/daily-notes.json` (daily notes folder, name format, template);
  - `.obsidian/graph.json` (colour groups, if Gumply has none of its own);
  - `.obsidian/types.json` (property types).
- **Written:** only `.obsidian/types.json`, and only when you change a property's type in a vault that already has `.obsidian/`. Just that one key is changed. Gumply never creates `.obsidian/`.
- **Templates** can use `{{title}}`, `{{date}}`, `{{time}}`, `{{date:YYYY-MM-DD}}` and `{{time:HH:mm}}`.

## Copies made by sync tools

These are recognised as conflicting copies:

| Tool | Name |
|---|---|
| Syncthing | `Note.sync-conflict-20261122-143005-ABCDEFG.md` |
| Nextcloud | `Note (conflicted copy 2026-11-22 143005).md`, `Note_conflict-20261122-143005.md` |
| Obsidian Sync | `Note (Conflicted copy Laptop 202611221430).md` |
| Dropbox | `Note (Anna's conflicted copy 2026-11-22).md` |

`Note 2.md`, `Note (1).md` and `Note-LAPTOP.md` (iCloud, Google Drive, OneDrive) can't be told apart from real pages by name. They're listed as *possible* copies only when the original exists and most of their lines match.

Gumply changes nothing in a copy until you choose **Keep page**, **Keep copy** or **Keep both**. The side you don't keep goes to the Trash and into the page's history.

## How this format may change

This page describes **version 1**.

- **No silent conversions.** Gumply never rewrites your existing files into a new form on its own, when it opens a vault or when it saves.
- **Additions** (a new optional key, file or syntax that older Gumply versions keep as they are) can come in any release. This page gets a new minor version.
- **v1.7 (additive):** web embeds (a raw `<iframe>` line) and website pages (`gumply-web:`). Older Gumply versions show the line as a raw HTML block and the key as a property, and keep both byte for byte.
- **v1.5 (additive, in progress — not yet released; lands with rc.3+):** inline spoilers `||text||` and block spoilers as a `> [!spoiler]-` callout. Older Gumply shows the pipe pair and reads the callout as a callout; the bytes are kept.
- **A change older versions would misread** only comes in a major release. It comes with a note in the release notes, and with an optional conversion you run yourself. That conversion shows what it will change first, and keeps every changed file's old version in history.
- **Gumply is tolerant when reading.** Keys, files and fields it doesn't know are left as they are, never dropped.
