# Troubleshooting, and where your data lives

## Where your data lives

**Your notes are in your vault folder**, as plain files:

| In the vault | What it is |
|---|---|
| `*.md` | your pages; a page's sub-pages are in a folder with its name |
| `*.canvas` | your boards |
| `*.base` | your database views |
| `attachments/` | images and files you added |
| `.trash/` | pages you deleted, until you empty the Trash |
| `.gumply/history/` | [version history](version-history.md) |
| `.gumply/conflicts/` | backups made by **Keep mine**, so the other side of a conflict is never lost |
| `.gumply/types.json`, `graph.json` | property types (when there's no `.obsidian`) and graph settings |
| `.gumply/mcp.json`, `mcp-log.jsonl` | [AI apps](ai-apps.md) access, and what they did |
| `.obsidian/` | Obsidian's settings, which Gumply reads (and writes only a property type you change) |

**The desktop app's own settings** (your vaults list, window size, language and theme) are outside any vault:

- Linux: `~/.config/Gumply/gumply-desktop.json`
- Windows: `%APPDATA%\Gumply\gumply-desktop.json`
- macOS: `~/Library/Application Support/Gumply/gumply-desktop.json`

To back up your notes, back up the vault folder. To move to another computer, copy it.

## "This page changed on disk"

Another app (or another window of Gumply) changed the page while you had unsaved edits. Gumply never overwrites it without asking:

- **Reload** shows their version; your unsaved edits stay in the page's [history](version-history.md) as **Before reload** (if they can't be kept, Gumply says so and asks first);
- **Keep mine** saves yours, and keeps theirs as a backup in `.gumply/conflicts/`.

Both sides are also in the page's [version history](version-history.md).

Gumply notices such a change even when the other app keeps the file's size and modification time, or when the file system stores times only to the nearest 2 seconds.

## "Read-only file"

The page's file can't be written: it's read-only on disk (its permissions, a locked sync folder, a read-only drive). The status at the top says **Read-only file**, your edits stay on the page, and nothing is lost. Make the file writable again (in your file manager or sync tool), and Gumply saves it by itself; **Retry** saves at once.

## A page I deleted

Look in **Trash** at the bottom of the sidebar. A page deleted in another app may have its last versions under **Trash → Earlier versions of deleted pages**.

## A conflicting copy appeared

Your sync tool kept both sides of an edit made on two devices. See [Sync with other apps](sync-with-other-apps.md).

## A big vault: "Indexing links…" or "Arranging the graph…"

Both are normal in a vault with thousands of notes and go away by themselves. Your pages open meanwhile. See [Big vaults](links-and-graph.md#big-vaults).

## An AI app can't connect

See the troubleshooting section of [docs/mcp.md](../../mcp.md#troubleshooting). To see exactly what happens when an AI app starts Gumply, set `GUMPLY_MCP_TRACE=/path/to/trace.log` in the AI app's settings for Gumply; the file records each step.

## The app doesn't start

- **Linux AppImage:** it needs FUSE 3 (`fusermount`). On Ubuntu: `sudo apt install fuse3`. Settings → AI apps says so too if it's missing.
- **Windows and macOS:** the first start needs one confirmation, because the app isn't signed yet. See [Getting started](getting-started.md#install).

## A blank window or a crash in the desktop app

The desktop app keeps a small log of each launch and of any crash or hang. **Help → Open Logs Folder** opens it; send `main.log` when you report a problem. It never contains your notes or their names.

- Linux: `~/.config/Gumply/logs/main.log`
- Windows: `%APPDATA%\Gumply\logs\main.log`
- macOS: `~/Library/Application Support/Gumply/logs/main.log`

Older lines are in `main.log.1` next to it.

## Report a problem

Open an issue on [GitHub](https://github.com/arslanarm/gumply/issues). Say what you did, what you expected and what happened, with your system and Gumply's version (**Help → About Gumply**). Please don't attach notes you wouldn't want to be public: issues are public.
