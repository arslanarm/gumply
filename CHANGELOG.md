# Changelog

What changed in each Gumply release, newest first. Installers and full release notes are on [GitHub Releases](https://github.com/arslanarm/gumply/releases) (from 0.5.0 on).

## Unreleased

**Fixed**
- **Keep mine: the other device's version is now saved as a visible “Gumply sync conflict” copy beside the page, board or database, and syncs to your other devices.** The hidden backup in `.gumply/conflicts/` is still kept. If the copy can't be written, Keep mine doesn't overwrite the file and shows a message explaining that the other version's copy failed.

## 1.1.0-rc.15: shared vaults, live editing that starts reliably, and quicker typing on long pages (2026-12-15)

The fifteenth test version of Gumply 1.1.

**Improved**
- **Typing on very long pages is quicker.** On each key, parts of the editor went through the whole page again: hidden spoilers, code colouring, numbered lists, columns, tag chips and the hint on an empty line. Now they look only at what the key changed, and the same goes for edits that arrive from another device in a live page. On a 1 MB page (about 25,000 paragraphs) a key now takes about 0.17 s to show instead of about 0.2 s, and the editor's own work per key went from about 27 ms to about 7 ms. On a page with drawings tied to its paragraphs, only those paragraphs are measured after each key, not every one.
- **Linking a big vault to a new device is much faster.** The desktop app re-checked the whole vault, and every link in it, after each file it downloaded, so linking took longer and longer the more notes there were. Now it adds each new note on its own and works out the links once. In our tests, linking a 1,000-note vault took about 20 s instead of about 100 s, and a 10,000-note vault about 4 minutes instead of well over an hour (after 30 minutes it had downloaded fewer than half of the notes).

**Fixed**
- **Live editing: a page whose live session couldn't start when it was opened now joins by itself once the connection is ready.** If a page was opened offline, during startup, or right after switching vaults, it used to stay a normal page until you left and opened it again. It now retries when live editing becomes ready or on the next edit or focus, logs each retry and its outcome, and a page whose live room ended rejoins the same way. Typed text still saves within 15 seconds while it waits, and the page shows "Connecting live…" during the wait.
- **Live editing: a long session that fills its 16 MB room now pauses live editing for that page instead of leaving it live with nowhere to send text.** The text stays in the page, which saves and syncs normally, and the log names `live_session_full`.
- **Live editing in the browser: a member of a shared vault joins a live page as the role they really have.** A read member's page now locks read-only and never writes a local edit, and a refused live join says why in the console and the desktop log (`live_refused:<code>`).
- **Live editing: a page opened while a synced vault is still starting says "Connecting live…" and no longer gives up after 15 seconds saying live editing is unavailable.** The page waits for the live session to become ready during startup, saves what you type normally once 15 seconds have passed while it waits, and merges that saved text with the room when the session opens; its 15-second wait for the room's text starts only after the session opens.
- **Live editing: a read member who opens a shared page before its owner no longer stays "live" with an empty session.** The page waited 15 seconds as usual, then gave up quietly and showed the synced file again, read-only.
- **Live editing in the browser: text typed while the network was gone reaches the other devices as soon as the browser reconnects.** The resend no longer waits for the outbox cleanup write, which could be slow in Firefox and held back the typing for seconds.
- **Live editing in the browser no longer silently stays off on a page opened while sync is still starting.** If the page was opened while the freshly opened synced vault was still starting, it either waits for live editing to be ready or says live editing is unavailable, instead of staying a normal page with no notice.
- **Live editing: a page opened right after linking a vault goes live at once.** If the page was opened before live editing had finished starting for the vault, it stayed a normal page until you left it and came back. It now waits for live editing to start and joins then.
- **Live editing: a conflict copy you already saw no longer changes its name a few seconds later.** When another device made the same conflict copy at about the same time, the later identical copy could replace the one you had, giving it a new name. The first copy now keeps its name and the later one takes that name instead; on the other device that copy is renamed, so a link that used its old copy name no longer resolves there.
- **Live editing: pasting two copies of a line while the other device moves the same line keeps them.** Before, the two pasted copies could be taken for the line the other device moved and dropped; they now come back beside it (a copy can show twice, but nothing is lost).
- **A tag in a line you turn into a code block no longer stays styled as a tag.** The `#tag` chip kept its look inside the new code block until the page was reopened.
- **Live editing: no conflict copy when the other device's leaving ends the live session while you type.** If the other device made the last edit and left, the live session ended for you too, and your next sync could still save a "Gumply sync conflict" copy of the page. The page now reports where its live session stood when it ended, as it does when you close it, so the sync recognises the other device's version and merges without a copy. A real clash still gets a copy.
- **Live editing: opening a page someone is typing in no longer makes a needless conflict copy.** If your copy of the page had a change of its own on another line, it was merged in when you opened the page. But when the other person had just typed a space at the end of a line, your change went to a "Gumply sync conflict" copy instead. It is now merged, and their space stays.
- **Sync: renaming a page no longer starts its sync history over.** A page renamed or moved in Gumply (from its title, the sidebar, a move to another page or folder, or through the API) also changes the title stored in the file, so sync saw a new page and sent the old one to Trash. On the other device, the page's History then started again from the rename. Sync now sends it as a move of the same page, with its History. A file renamed in another app is recognised as before (when its contents didn't change).
- **Live editing: renaming a live page no longer leaves two pages.** If you renamed a page while another device was editing it live, that device got the page under its new name as well as keeping the old one. After the live session, the old page came back, or a "Gumply sync conflict" copy appeared. Now the rename reaches the other device once its live session ends, as one page with what both of you typed. While it is still editing, the other device keeps showing the old title.
- **Live editing: a page renamed on another device takes its new name while you're still editing it live.** Before, the page kept its old name and title on your device until the live session ended. Now it moves to the new name at once, and the title shows the new one, without reloading the page or interrupting your typing. Only the page's properties (such as its title) come over from the other device; the text stays what you are both typing. If a property was changed on both devices, yours is kept, and the other value is in the page's History. A rename isn't followed during the session if you renamed the page too, if another file already has the new name on your device, if the page was moved to Trash, or if you can only read the vault: as before, those changes wait until the session ends.
- **The app no longer says "No pages yet" while your pages are still loading.** On a first start, while the demo was being written, or on a slow start, the main area offered to create a first page although the pages were only still loading. It now says "Loading pages…" until the list arrives, and shows the error if the list can't be loaded.
- **Shared vaults: someone who can only read now keeps getting the owner's changes after watching a page live.** While they watched, their device saved the page with its own time stamp. Sync then took it for an edit of theirs, so the page stopped following the owner, and each later change from the owner arrived as a new "Gumply sync conflict" copy. A reader's device no longer saves a page it can only read. A device that already has such a page gets back in step at its next sync: the page takes the owner's version, and the old file is kept in the page's History. If anything else in the file differs, it still gets a copy.
- **Desktop: quitting right after a live page got an update no longer asks about unsaved changes.** If the other device's edit reached the open page while the app was saving everything before quitting, the page could be counted as still saving, and the app asked whether to quit anyway although nothing was lost. The page is now saved again before the app decides.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- Update every device that edits together, and the people you share vaults with, so the live-editing fixes work on both sides.
- For the browser app, the server needs the new web build. The shared-vault fix for someone who can only read also needs the new sync server; the person who runs the server updates both.
- Known limit: a page whose live editing failed to start (for example while offline) goes live only once you open it again. This is being fixed.

**Quality**
- Typecheck clean. All unit tests, the desktop tests (including two-device, live-editing, crash and quit tests) and the end-to-end suite on Chromium and Firefox pass in CI.

## 1.1.0-rc.14: very long pages, safer saving and live-editing fixes (2026-12-14)

The fourteenth test version of Gumply 1.1.

**Improved**
- **Very long pages open and can be edited.** A 1 MB page (about 25,000 paragraphs) used to run out of memory in the browser and took about 40 s to open in the desktop app. In the browser it now opens in about 8.5 s, using about 120 MB, and each key takes about 0.2 s to show (about 0.9 s with only the opening fixed). Typing on any page also does less work: the page is written out for saving when it saves, not on every key.
- **Big graphs are arranged faster.** The layout of graphs with more than 1,500 pages now runs as compiled code (Rust, as WebAssembly) instead of JavaScript: on a 10,000-page vault the layout itself takes about 2.4 s instead of 3.9 s in Chrome and 5.3 s in Firefox, with the same picture, and the whole wait for the global graph to settle is about a quarter shorter. A big graph is now also arranged the same way in every browser and in the desktop app; before, Chrome and Firefox each laid it out a little differently. If the layout can't load, the graph says so (with the code `graph_layout_wasm_failed` or `graph_layout_worker_failed`) and shows the pages where they started, instead of arranging forever.

**Fixed**
- **A page you leave while its last save fails is no longer forgotten.** If the save of a page you had just closed failed, nothing asked about it again. Now quitting or switching vaults tries it once more and, if it still fails, asks before closing, as for an open page. A save that is only slow is waited for without asking.
- **Live editing: with two live pages open, one page's state no longer shows on the other.** While a page was still joining its room, a notice meant for it (such as "offline", or that its live session had closed) could also reach every other open live page. Each notice now goes only to the page it is for.
- **Live editing: text typed while the connection was down is no longer lost when the app closes before it saves.** If you typed in a live page while the other devices couldn't be reached, and the app quit, crashed or switched vaults before the page saved, the next time you opened the page that text could be gone. It is now kept: the page opens with a conflict copy beside it holding what you typed, so you can take it from there.
- **Live editing: typed `**bold**` and `_italic_` close again while another device is editing the page.** When the other device's edit arrived just after you typed the closing `**` or `_`, the bold or italic ran on to the end of the line. It now stops where you closed it, as it does when you're alone in the page, and bold turned on with Ctrl+B (Cmd+B) before typing is kept the same way.
- **Live editing: a word you selected and then moved away from is no longer typed over.** After a double click (or a triple click) and End or an arrow key, the next key could replace the selected word or line when the other device typed at that same moment: the page put the old selection back. The text you typed stays, and what you had selected is kept.
- **Live editing: a space typed at the end of a line while a page reconnected no longer disappears.** A space, tab or other blank typed at the start or end of a line while a page was getting back into its live session could be dropped, so the next word ran into the previous one. What you type then is now kept exactly, and the page stays live when the other device changed a different part of it meanwhile. Only when your typing can't be combined with the other device's changes exactly (for example, both of you changed the same line) does the page go on as a normal page with your text and say live editing is unavailable for it.
- **Live editing: opening a page someone is already editing shows "Live with" at once.** It used to take up to 15 seconds: a device already on the page only said it was there when it joined itself or at its next 15-second renewal. It now says so again each time another device joins.
- **Live editing: a list item put back after both devices rearranged a list goes back into the list.** When the other device moved the item yours had been put under, and then moved that one too, your item ended up at the end of the page after "(kept from a live edit)". It now goes back into the list where that item was.
- **Live editing: no more conflict copy after typing together and leaving.** When two devices edited a page live and one left first, the other device's next sync could find the page changed on both sides and save a "Gumply sync conflict" copy, even though the live session had already merged both. A device that leaves now marks its sync of the page with the point of the live session it left at, but only if the file is still exactly what the session wrote. The device that stays recognises that point in its own session and merges without a copy. A file changed any other way (offline, by another app, restored from History) still syncs without the mark, so a real clash still gets a copy.
- **Saving is safer if the computer crashes or loses power.** A page, board or database you save, a version you restore, a change from sync and the app's settings now reach the disk before they replace the old file, so a crash right after saving can no longer leave a note empty or half written. On Windows, a save that another program (an antivirus or OneDrive) holds up for a moment is tried again instead of failing.
- **Sync: the desktop app's log now says why a sync stopped or kept a conflict copy, without naming your notes.** A failed download, a merge that clashed or had no common version, and a conflict copy kept only once were never written to the log on desktop. They are now, as codes and counts; a note or a copy is named only by its kind and a short code that changes with each start of the app.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- Update every device that edits together, and the people you share vaults with, so the live-editing fixes work on both sides. Starting Gumply with `GUMPLY_LIVE_EDITING=0` turns live editing off.
- For the browser app, the server needs the new web build (the person who runs it updates it).
- Known limits: a page open when Gumply starts, or right after switching vaults, may only go live once you open it again; typing in a browser page of a vault someone else shared with you isn't live yet. Both are being fixed.

**Quality**
- Typecheck clean; all 5,418 unit tests pass in CI. The 102 desktop tests pass in CI, including two-device, live-editing, crash and quit tests; on a local run, 3 tests known to be flaky under load passed on a rerun. The end-to-end suite passes on Chromium and Firefox.

## 1.1.0-rc.13: faster Backspace in live editing, a faster graph and safer list edits (2026-12-12)

The thirteenth test version of Gumply 1.1.

**Improved**
- **The graph settles about twice as fast on big vaults.** Arranging the global graph of a 10,000-page vault now takes about half as long, with the same picture: the layout itself is about 4× faster, and the rest of the wait is loading and drawing the graph.

**Fixed**
- **Live editing: holding a key in Firefox no longer reaches the other device one character at a time.** Each key waited for the previous one to be saved to disk before it was sent, and in Firefox each save takes a few hundred milliseconds. Keys are now sent at once and saved afterwards, several at a time. Live editing also no longer keeps every edit ever typed on disk: what was sent is cleared once the page is saved. Both ends now log how long edits wait (in the browser console as `[gumply live]`).
- **Live editing: a key typed while a page reconnects reaches the other device.** A key typed in the moment a page was getting back into its live session could go out ahead of the edits it was resending, and the other device then dropped those edits; what you typed next could then stop showing up there. Edits typed while the connection is down are now also always resent, however slow the disk is.
- **Sync: a disk error while saving an edit that is about to be sent is no longer ignored.** Flushing the folder of that saved edit could fail for any reason and sync went on as if it had worked. Now only the failures that mean "this system can't flush a folder" (as on Windows) are let through; any other disk error stops that sync round with an error, as other disk errors do.
- **"Gumply can't write to this folder" no longer names Windows on macOS and Linux.**
- **Live editing: more list edits on both devices keep every word.** What you went on typing in an item after the other device had already seen its start is no longer lost when that device moves the item. An item you put in a list the other device took apart at the same moment comes back as a list item, not as a plain line. And a device coming back after a dropped connection no longer makes the other device drop an item it had moved. An item both of you moved and both lost now comes back on both devices and shows twice; Gumply no longer removes one of the two, since it can't be sure the other is the same item.
- **Live editing: an item you moved is no longer lost when the other device adds a line with the same words.** Gumply used to decide whether the other device already had your moved item by counting items with the same text, so a new line with those words, or a device coming back after a dropped connection, could make it drop yours. Each device now says which items it moved, by their identity, not their text. With a device that hasn't been updated yet, an item you both moved may show twice.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- Update every device that edits together, and the people you share vaults with: the live-editing fixes work best when both sides have rc.13. With a device still on rc.12, an item you both moved in a list may show twice; none is lost. Starting Gumply with `GUMPLY_LIVE_EDITING=0` turns live editing off.
- For the browser app, the server needs the new web build (the person who runs it updates it).
- Known limits: a page open when Gumply starts, or right after switching vaults, may only go live once you open it again; typing in a browser page of a vault someone else shared with you isn't live yet. Both are being fixed.

**Quality**
- Typecheck clean; 5,128 unit tests pass, and all 100 desktop tests, including two-device, two-account, live-editing, sleep, offline and crash tests; the end-to-end suite passes on Chromium and Firefox.

## 1.1.0-rc.12: live editing in the browser and fixes for sleep, offline and Windows (2026-12-12)

The twelfth test version of Gumply 1.1.

**New**
- **Live editing in the browser.** A synced page open in the browser app is live too: you and your other devices, desktop or browser, type in it at once and see each other's cursor. The browser is one more device of your account, and the vault keys stay in the browser's engine, as before. A page is live in one tab at a time; in another tab it opens as a normal page. To turn it off in a browser, clear "Live editing in this browser" in Settings > Account.

**Fixed**
- **Windows: syncing a vault no longer fails with EPERM.** Linking a vault, turning sync off, downloading a vault and opening one shared with you failed with EPERM every time on Windows; a shared vault stayed empty and said "Needs attention". Gumply now also tries again a step that Windows Defender, an indexer or OneDrive holds for a moment. If Windows still doesn't let it write to the folder (Controlled Folder Access, OneDrive), the vault says which folder and offers "Choose another folder…". The log says which step failed.
- **Windows: Gumply says when it runs as administrator.** Files it creates then belong to Administrators, and your normal account may later not be able to change or delete them. Gumply now says so once at such a start; start it normally instead.
- **Tab and Shift+Tab stay in the page.** Outside a list, a table or code they used to move to the page header, so what you typed next became a page property, and two spaces could open the "…" menu on Delete and send the page to the Trash on every synced device. They now do nothing there. Esc leaves the text, and Tab then moves through the app. The "…" menu no longer opens on Delete: Delete is its last item, after a separator.
- **Live editing after sleep: typing crosses again within seconds.** After the computer slept or the network dropped, the live connection could stay dead for many minutes with no notice, and typing stopped reaching the other device. Gumply now notices a silent connection within about 10 seconds (at once on wake), shows that live editing is paused, and reconnects as soon as the network is back.
- **Live editing in the browser after sleep or a network change.** When the computer wakes, the network comes back, or you return to the tab after a while, the browser app now reconnects live editing at once, instead of waiting for a connection that may be dead. While the network is gone, the page says live editing is paused, and your edits are kept.
- **Live editing: indenting a list item while someone else edits next to it no longer loses text.** When two devices changed the same part of a list at once (Tab, Shift+Tab, Backspace at the start of an item), an item, or what one of you was typing in it, could vanish on both. What a device loses that way now comes back about a second later: in the other device's copy of the item when it can tell which one that is, otherwise as an item where it was, or, if there is no such place, at the end of the page after "(kept from a live edit)". An item both of you moved comes back once; in rare cases (several items with the same text moved at once) one can show twice, but none is lost.
- **Sync: an edit made by another app just before a file arrives from sync starts a round at once.** It used to wait for the next change or the 5-minute check.
- **Live editing: a page you leave and open again right away stays live.** If it was opened again while it was still saving your last edits for the other devices, finishing that save ended the page's new live session too. Your typing then reached no one, until you opened the page once more.
- **Live editing: what you type while your connection is down is in the page when it comes back.** Only the first key typed offline used to reach the others, and text deleted offline came back; the rest ended up in conflict copies. The other device also no longer ends the shared page while you are away for a short while (up to 2 minutes), so your typing merges into it. If the page did end while you were away, or you may no longer join it, yours stops being live and saves and syncs as usual, instead of seeming live while your typing reached no one. When you can no longer join, the page says live editing is unavailable.
- **Live editing: a pause doesn't end a shared page.** After 30 seconds with nobody typing, the page used to stop being live on every device, and what you typed next reached the others only through sync, if at all. Now a live page stays live while another device has it open, and goes on after a pause. It ends, and is saved for your other devices, once you are the only one left on it, or after about 10 minutes with nobody typing. Until then, devices not on the page and the page's History get it when the session ends; each device's own copy of the page is saved as you type.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- Live editing stays on. Update every device that edits together, and the people you share vaults with: the fixes above work best when both sides have rc.12. Starting Gumply with `GUMPLY_LIVE_EDITING=0` turns live editing off.
- Known limits: a page open when Gumply starts, or right after switching vaults, may only go live once you open it again; typing in a browser page of a vault someone else shared with you isn't live yet. Both are being fixed.

**Quality**
- Typecheck clean; 5,032 unit tests pass, and 99 of 100 desktop tests (the other is a known timing issue in a test, not in Gumply), including two-device, two-account, live-editing, sleep, offline and crash tests, and the end-to-end suite passes on Chromium and Firefox.

## 1.1.0-rc.11: a grouped "/" menu, better lists and recovery words (2026-12-12)

The eleventh test version of Gumply 1.1.

**New**
- **Add a computer with your recovery key.** When your account is already set up on another device, Account now has a field for the 12 words, next to "Add a device…". Before, the desktop app only told you to use the recovery key and had no place to type it.
- **New recovery key.** If you lost your recovery key, make a new one in Account on a device that is set up. Gumply asks first, shows the 12 new words, and checks two of them. Only then does the old key stop working. The words can't be shown again later, because Gumply never stores them.

**Changed**
- **The "/" menu is in sections:** Basic blocks, Lists, Media, Embeds, Boards and databases, and Advanced. Each block shows an icon, a line about what it does, and the markdown that makes it, such as `##` or `-`. Typing still searches every block, in English and in your language. Only the sections with a match stay, and the best match is picked. Near the bottom of the window the menu opens above the line. There is also a new **Text** block, to turn a block back into plain text.

**Fixed**
- **↑ in the "/" or "[[" menu on a page's first line moves in the menu.** It used to jump to the page's title, leaving the menu open.
- **Editing lists.** Tab in a list no longer sends the cursor out of the page (the next letter typed was lost). A numbered list stays in order after you join or indent items. Typing `1) ` starts a numbered list. "Turn into" on a list item changes only that item, with its sub-items. Lists pasted from Google Docs keep their nesting. To-dos line up with bulleted items, and an open to-do under a done one is no longer struck through.
- **Sync: a file another app saves again with the same content no longer counts as an edit.** Apps that empty a file before writing it back used to start a sync round for nothing.
- **Sync: a folder replaced while one of its pages is open live stops getting live edits.** Live editing used to check the folder only when the page opened, so other devices' typing could go on reaching the new folder's page with the same name. Now the round that finds the folder replaced also closes live editing. A vault turned on, turned off or changed to read-only while another one was syncing is no longer sometimes undone.
- **Sync: a large attachment downloads without holding it in memory.** Every download was read whole a second time, so a 90 MB file took about 180 MB of memory for a moment, more for larger files. Now it goes straight to disk as it arrives.
- **Sync no longer makes a second conflict copy with the same text.** When two devices kept the same change in a conflict copy of a page at about the same time (for example, both left a live page right after one joined it), you got two identical copies. Now a copy whose text another copy of that page already holds isn't made, and the two devices keep one.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- Live editing stays on, as in rc.10. Update all your devices, and ask the people you share vaults with to update too.

**Quality**
- Typecheck clean; 4,881 unit tests and 97 desktop tests pass, including two-device, two-account, live-editing and crash tests, and the end-to-end suite passes on Chromium and Firefox.

## 1.1.0-rc.10: live editing is back on (2026-12-12)

The tenth test version of Gumply 1.1.

**New**
- **Live editing is on.** When the same synced page is open on two of your devices, or by two people sharing a vault, you both type in it at once and see each other's cursor. It was turned off in rc.7 to rc.9 while problems found in testing were fixed; those fixes are in rc.9 and this version. Starting Gumply with `GUMPLY_LIVE_EDITING=0` turns it off.

**Fixed**
- **Live editing: a page opened with no connection can be edited at once.** It used to stay read-only, even after the connection came back. Now it's a normal page that saves and syncs as usual, and goes live the next time you open it.
- **Live editing: what you type right after opening a live page is kept.** Keys pressed while the page was joining the other devices went nowhere. Now the page can be typed in at once, and what you type is added to the shared page when it arrives. If it can't be added, the page stays a normal page with your text.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- Update all your devices, and ask the people you share vaults with to update too, before you type in the same page together. Live editing needs rc.10 on both sides.

**Quality**
- Typecheck clean; 4,803 unit tests and 96 desktop tests pass, including two-device, two-account, live-editing and crash tests, and the end-to-end suite passes on Chromium and Firefox.

## 1.1.0-rc.9: separate account and vault settings, safer renames and sharing (2026-12-11)

The ninth test version of Gumply 1.1.

**New**
- **Your account and each vault now have their own settings.** The Sync dialog mixed the two, so it was hard to tell what affects only the open vault. The bottom of the sidebar now has two lines:
  - **The vault's line** starts with its name and says whether it syncs. It opens the settings of this vault only: sync, the folder, its name and the people in it. You can also right-click a vault in the vault rail and choose **Vault settings…**.
  - **Your avatar** opens Account: sign-in, your devices and invitations from other people. It has a mark when you need to sign in again, when this device was removed, or when an invitation is waiting.
- **Your synced vaults are listed in Account**, with the ones shared with you. **Open** switches to a vault on this computer. **Download…** puts one that isn't here into a new folder, which you can choose, and leaves your other vaults as they are.
- **Rename a synced vault on the desktop**, in its settings. Stopping sync and removing a device now ask first.

**Fixed**
- **Live editing: tags and other properties changed in another app are now taken into the open page.** They used to go to a conflict copy. Other devices get them when the live session ends.
- **Live editing: a page can no longer stay read-only after you come back to it.** It happened when another device still had the page open, or when both opened it at the same moment.
- **Live editing: a change another app makes to a page while you're away from it is kept when you come back.** If another device still had the page open, its text used to replace the change. Now the change is merged into the page. If it can't be merged, it's kept in History and a conflict copy.
- **Live editing: a change that was already synced is no longer lost when you open the page live for the first time.** If another device had the page open, its text replaced the change without a copy. Now the change is kept in History and a conflict copy, or merged if it was never synced.
- Live editing: what you type after coming back to a page a second time reaches the other devices again.
- **Renaming a page while someone else changes it keeps one page with both changes.** It used to leave two pages, and the device that renamed it kept the old text. If the new name was already taken on this computer, the page keeps a conflict copy name.
- **Your new page is no longer overwritten when someone renames another page to the same name.** Both are kept: yours gets a conflict copy name. Sync could also stop with an error in that case.
- **When you're allowed to edit a shared vault you could only read, Gumply asks before it uploads your files.** Files you had added or changed until then used to be uploaded without a question, and everyone in the vault could see them. Now you choose: upload them, or keep them on this computer. You can still upload them later in the vault's settings.
- **An edit made just after sync updated a page is sent at once.** Within 5 seconds of a download, a change to the same page, in Gumply or in another app, used to wait for your next change or the check every 5 minutes.
- **An older Gumply no longer deletes sync settings files that a newer version added.** It didn't see them in the folder, so it took them as deleted and removed them on every device. Now it leaves such files on the server untouched and doesn't put them in its folder.
- **Continue on the review of many changes is enough once** when linking a folder was cut off. You used to be asked a second time about the rest of the same files.
- The review of many changes no longer counts Obsidian's own settings files, which Gumply never uploads.
- Adding many files to a vault you can only read no longer opens the review of many changes, which also held up other people's changes.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- Update all your devices, including the people you share vaults with, so vault names and the new sharing questions work everywhere.
- Live editing (typing together in the same page) is still off. The live-editing fixes above are in place for when it comes back.

**Quality**
- Typecheck clean; 4,747 unit tests and 91 desktop tests pass, including two-device, two-account and live-editing tests, and the end-to-end suite passes on Chromium and Firefox.

## 1.1.0-rc.8: vaults listed by name, safer sharing and fewer conflict copies (2026-12-11)

The eighth test version of Gumply 1.1.

**New**
- **Synced vaults are listed by name.** The list used to say only which device created a vault and when. A vault gets its name when you turn sync on: the folder's name on the desktop, or the name you gave it in the browser app. Renaming it in the browser app changes it in your other devices' lists. Vaults you already sync keep the old line until they're renamed. The name is encrypted like your notes. Update all your devices: an older version removes the name.
- **Choose where a shared vault goes.** When you accept an invitation, Gumply suggests the place you chose last time. It also tells you if it can't write to the folder you pick, or if that folder is gone.
- **A warning before your files go into someone else's vault.** When you link a folder that has files to a vault another person shares with you, Gumply says how many files will be uploaded and who shares the vault. Pressing Enter cancels.

**Fixed**
- **A synced vault's folder can no longer be mistaken for another one.** If the folder was deleted or moved and a different folder took its place, Gumply could upload the new files and delete the old ones everywhere. Now nothing syncs; the Sync dialog says what happened and offers **Link again**.
- **The review before a large sync no longer gets skipped when another device has just joined.** If many of your files were replaced or deleted at that moment, the changes could go out without asking. Gumply now asks on both devices.
- **The Sync status says what is true for this vault.** It used to say "Synced" when you had lost access to a shared vault or had to sign in again. A vault that already syncs no longer offers "Sync this vault" while your sign-in needs renewing, and you can link a shared vault again after losing and regaining access.
- **The Sync status stays in the sidebar when you add a device.** It used to disappear until you reopened the app. It now also appears on the new device right away.
- If the folder of a shared vault you accepted can't be connected, Gumply now says so.
- **Linking a folder with files to a shared vault you can only read now works.** It used to end in an error. Gumply downloads the vault, keeps your own files on this computer and lists them as not synced. It tells you so before you continue.
- **After you lose access to a shared vault and turn sync off, "Upload this vault as a new synced vault" does that.** It used to try the old vault again and end in an error.
- **A change made right after opening a synced vault, or a change from another device that arrived in that moment, is no longer left waiting** until the next edit. Gumply now syncs once more as soon as it connects.
- **Edits to different paragraphs of one page on two devices now merge.** They used to make a conflict copy every time, because both devices had also updated the page's "updated" date.
- **A synced change to a page that's open in live editing is no longer lost.** If another device changed, renamed or deleted the page during the session, that change now arrives when the session ends.
- **A device that joined an existing vault now merges edits to a page changed on both sides.** It used to make a conflict copy until it had synced that page once.
- Live editing: opening another page right after leaving one no longer leaves the other device in the old session.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- **Update all your devices**, including the people you share vaults with: an older version removes a vault's name.
- Live editing (typing together in the same page) is still off. It comes back once the last problem found in testing is fixed.

**Quality**
- Typecheck clean; 4,558 unit tests and 85 desktop tests pass, including two-device, two-account and live-editing tests, and the end-to-end suite passes on Chromium and Firefox.

## 1.1.0-rc.7: shared vaults always open as a new vault (2026-12-11)

The seventh test version of Gumply 1.1. rc.6 was tagged but never published: testing found that live editing could lose a synced change, so this version ships the same fixes with live editing turned off.

**New**
- **History shows which device a synced version came from** ("From Laptop", or "From Laptop (Ann)" in a shared vault). The rc.5 notes said History already did this. It didn't: synced versions showed the raw label "history.source.sync". Both are fixed now.

**Fixed**
- **Accepting an invitation to a shared vault now always opens it as a new vault**, in a new folder under Documents/Gumply named "Shared by <email>". Before, it was linked to the vault you had open, which could share that vault's notes with everyone in the shared vault. If you accepted an invitation with rc.5 or earlier, check that the vault you had open then holds only notes you meant to share.
- The vault rail's menu for creating or opening a vault no longer runs off the left edge of the window.
- Editing a page no longer changes the spacing after list markers elsewhere on the page.
- Editing a page no longer turns indented code inside a list or quote into a fenced block, or changes the spacing after a quote's `>`.
- **"Add a device…" works on a computer that already syncs.** It used to end in "Linking failed". It now says what to do on the new device, waits for its request and lets you approve it.
- **Linking a folder to a synced vault no longer fails if someone changes that vault while you look at the preview.** It used to end in "Something went wrong" with part of the files already downloaded. It now takes in the change and finishes.
- **Continue works in the review before a large sync when you've added a file from outside Gumply.** The same review used to come back every time. Now it goes through, and asks again only about changes you haven't seen.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- Live editing (typing together in the same page) stays off until the problem found in testing is fixed. It comes in a later test version.

**Quality**
- Typecheck clean; 4,390 unit tests and 82 desktop tests pass, including a two-account sharing test, and the end-to-end suite passes on Chromium and Firefox.

## 1.1.0-rc.5: easier first setup, names in shared History, safer vault switching (2026-12-10)

The fifth test version of Gumply 1.1.

**New**
- **People's names in a shared vault.** History, the "came back" notes and the review before a large sync now show "<device> (<person>)" for changes made by someone else. Your own devices keep their plain names.
- **Removing someone from a shared vault now changes the vault's key.** Changes made after the removal can't be read with the old key. If the change can't be made right away (for example offline), Gumply retries by itself and doesn't lose track of it.

**Fixed**
- **"Set up this device" works after "Add a device…" was pressed first.** Before, setup failed every time with "Something went wrong". It now finishes the setup, or tells you plainly that this account is already set up on another computer.
- **Gumply Sync no longer asks you to set up again when your sign-in needs refreshing.** If Gumply Sync can't be reached, the Sync dialog says so and retries by itself, and **Retry** works at once. If the sign-in really needs renewing, you get a **Sign in again** button. Your device and vault stay as they are. **Sign out** is now always available while you're signed in.
- **Starting sign-in twice** no longer shows an error from the first, abandoned browser tab.
- **Switching vaults is safer.** Switches no longer overlap. If a vault can't be opened (or opening takes over a minute), Gumply goes back to the vault you had open and tells you why. The vault rail shows "Opening…" instead of ignoring clicks.
- Failed sync steps are now written to the log, so problems can be diagnosed.

**Behind the scenes**
- The browser version of Gumply (export and import of vaults, hosting files) is in the code; it isn't online yet.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.

**Quality**
- Typecheck clean; 4,024 unit tests and 70 desktop tests pass, including a two-account sharing test, and the end-to-end suite passes.

## 1.1.0-rc.4: sharing a synced vault with another person (2026-12-10)

The fourth test version of Gumply 1.1.

**New**
- **Share a synced vault (Gumply Sync, invited testers only).** In **Settings → Sync…**, the vault you have open has a **Share** section: enter the other person's email and choose whether they can edit or only read. Both of you then see the same six words: read them to each other over a call or in person, and only if they match does the other person accept. Nobody, the server included, can slip a different key in between. After accepting, they choose a folder for the vault on their computer, and from then on changes go both ways.
  - Invitations show in the Sync dialog whenever you're signed in.
  - The owner sees everyone in the vault, can change someone's role, remove them, or take back an invitation that hasn't been accepted. Anyone else can leave.
  - Someone who can only read never uploads anything. If they change a page anyway, it stays on their computer and is listed under **Not synced**.
  - If you're removed or leave, sync stops for that vault and its keys are deleted from this computer. The files in your folder stay exactly as they are.
  - Removing someone stops them from getting anything more from the server straight away. Full protection for changes made after that comes with a later update, and the app says so when you remove someone.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.
- Sharing needs the matching Gumply Sync server update.

**Quality**
- Typecheck clean; 3,915 unit tests and 69 desktop tests pass, and all 1,331 end-to-end tests pass.

## 1.1.0-rc.3: a vault rail, Linux keyring fixes for Gumply Sync (2026-12-10)

The third test version of Gumply 1.1.

**New**
- **Vault rail (desktop).** A narrow strip at the side of the window lists your vaults; one click switches. Each vault shows whether it's synced. From the rail you can open or create a vault, show it in its folder, or remove it from the list. Turn it on or off with **Vault rail** in the command palette.

**Fixed**
- **Gumply Sync on Linux keeps you signed in.** On desktops other than KDE (Hyprland, Sway, GNOME and others), Gumply now picks the system keyring by itself, so no command-line flag is needed. If the keyring service (KWallet or GNOME Keyring) isn't running yet after a restart, Gumply starts it before it needs it. If the keyring is locked or missing, sign-in says so plainly and the guide explains how to fix it, instead of "something went wrong". Your saved sign-in is never thrown away because the keyring was briefly unavailable.

**Behind the scenes**
- The groundwork for sharing a vault with another person and for live editing together is in the code, but nothing of it is switched on in the app yet.
- Parts of a browser version of Gumply are in the code; it isn't online yet.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.

**Quality**
- Typecheck clean; 3,894 unit tests and 69 desktop tests pass, and the end-to-end suite passes.

## 1.1.0-rc.2: website pages, Gumply Sync for invited testers (2026-12-09)

The second test version of Gumply 1.1.

**New**
- **Website pages.** A page can show a whole website instead of text: **New website page** (sidebar or command palette), or **Show a website on this page** in a page's menu. A **Website | Notes** switch keeps your own notes about the site on the same page; **Show as a normal page** turns it back. In the file it's an ordinary page with a `gumply-web` property; export prints the title, a link card and the notes.
- **Gumply Sync (invited testers only).** Keep a vault in sync between your computers, end-to-end encrypted. In **Settings → Sync…**, sign in, choose **Sync this vault** on the first computer and link the others. During testing only invited accounts can use it; for everyone else nothing changes.
  - Attachments up to 100 MB are sent and received in pieces, so they don't fill memory.
  - If many pages would be deleted at once, sync stops and asks first (**Continue** or **Stop**). Deleted pages go to Trash.
  - When a page was changed on two computers, you keep yours and the other version arrives as a copy. The **Conflicts** view lists Gumply Sync copies (with the device they came from) and sync's backups, with **Show in folder**.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change.

**Quality**
- Typecheck clean; 3,631 unit tests and 68 desktop tests pass, and all 1,312 end-to-end tests pass.

## 1.1.0-rc.1: web pages inside notes, calmer big graphs (2026-12-08)

The first test version of Gumply 1.1.

**New**
- **Web pages inside your notes.** Type `/web` and paste an address, or paste a bare `https://` link on an empty line and choose **Embed**. The page shows inside the note, at a height you can drag. A toolbar has Reload, Open in browser, Copy link, Edit link, Turn into link and Delete. **Turn into → Web page** turns a line holding only a link into an embed.
  - In the file it's one ordinary `<iframe>` line, which Obsidian and other editors read as HTML (file format v1.7; see `docs/file-format.md`).
  - Search finds a note by the embedded page's address. Previews, HTML export and print show a link card instead of the live page.
  - **Settings → Show web pages inside notes** turns the live pages off on this device (a card is shown instead).
  - Only `https` addresses on the public internet are shown. Pages that refuse to be framed, or don't load within 30 seconds, show a card with **Open in browser**. Offline pages retry once when you're back online.
- **Big graphs stay readable.** When a large or spread-out graph is fitted, dots shrink with the zoom so groups no longer pile into each other, and the graph redraws about 40% faster.

**Docs**
- Getting started explains how to set up the Linux AppImage as an app (a stable name, a menu entry, the icon, uninstalling), in English and Russian.

**Behind the scenes**
- The first parts of Gumply Sync (a hosted, end-to-end encrypted sync service) are in the code, but nothing of it is switched on in the app yet.

**Updating**
- Test versions are offered only to test-version installs. Your notes and settings don't change; a note with a web embed opens in 1.0 as a plain HTML line.

**Quality**
- Typecheck clean; 3,302 unit tests, 62 desktop tests (12 skipped) and all 1,288 end-to-end tests pass.

## 1.0.1: right-click Paste works again (2026-12-07)

A small fix release for the desktop app.

**Fixed**
- **Paste** in the right-click menu works again in the desktop app. In 1.0.0 it did nothing, because the app refused the page's request to read the clipboard; it's now allowed for the app's own pages only, never for web pages framed inside a note.
- **Reload** on the "something went wrong" page always opens the start page, even when you've chosen a different page to open at startup, so a page that keeps crashing can't trap the window. Later reloads behave as usual.

**Updating**
- The app offers 1.0.1 by itself. Your notes and settings don't change; the file format is still v1.6.

**Quality**
- Typecheck clean; 3,039 unit tests, 49 desktop tests (12 skipped) and all 1,274 end-to-end tests pass.

## 1.0.0: Gumply 1.0 (2026-12-07)

The first stable release of Gumply: notes, boards and databases in plain files you own, readable by Obsidian and any text editor. The code is the same as 1.0.0-rc.12, after twelve test versions. This entry sums up what's new since 0.10.0; the rc entries below have the details.

**New in 1.0**
- **Draw on your notes:** a pen, an eraser and shapes (rectangle, ellipse, diamond, triangle, star, line, arrow) over the text. Drawings stay on their words as the text changes, are kept beside the note so the Markdown is untouched, and have their own History.
- **Images:** a vault-wide **Gallery**, an image viewer, and **gallery** and **carousel** blocks (`/gallery`, `/carousel`) filled from your vault, from your computer or by drag and drop.
- **Spoilers** (`||hidden||` and `/spoiler`), **page backgrounds** (palette colours, gradients, your own gradient), and **any colour** for text and backgrounds.
- **Graph:** Unpin all, and a **Weightless** mode where the groups float freely.
- **Whiteboards:** more shapes, and pen colours and widths that are remembered.
- **Tables** that work like a spreadsheet, a better **Calendar** view, and cleaner **paste from Google Docs**.

**Safer**
- Untouched text keeps its exact spelling, and a page with unsaved changes is never deleted.
- Renames and moves always take a page's folder along, restoring from Trash brings History back, and every delete is noted in a small log in the vault's `.gumply` folder.
- The desktop app recovers from a crashed or frozen window, never hangs on quit or reinstall, and keeps a log for problem reports (**Help → Open Logs Folder**).

**Updating**
- Gumply 1.0.0 is offered by the app's automatic update, including to test versions. Your notes and settings don't change; the file format is v1.6 (see `docs/file-format.md`).

**Quality**
- Typecheck clean; 3,034 unit tests, 47 desktop tests (12 skipped) and all 1,274 end-to-end tests pass.

## 1.0.0-rc.12: recovering from a frozen window, a log file (2026-12-05)

The twelfth release candidate for Gumply 1.0.

**Fixed**
- **A crashed page comes back.** If the page inside the desktop window crashes, Gumply reloads it once. If it crashes again within a minute, a short error page offers **Reload**, **Open Logs Folder** and **Quit**, instead of an empty window.
- **A frozen window no longer blocks quitting or reinstalling.** When the page stops responding, closing or quitting waits briefly for it to recover and then offers **Quit anyway** or **Reload**; quitting no longer hangs. A slow page that is still working is never closed, so typing in progress is not lost.
- **Starting Gumply again revives a crashed or frozen window.** Before, a second launch only brought the stuck window forward. A healthy or merely slow window is still only brought forward. Gumply can tell that a window is frozen only after it ignores a click or key press, so **if Gumply is frozen, click in the window once before you restart it.**
- **An error screen instead of a blank window.** If the interface itself fails, Gumply shows "Something went wrong" with **Reload** (which saves what it can and opens the start page) and, in the desktop app, **Open logs**. Your pages stay on disk.
- **Carousel with one image at a time now shows that it has more.** In one-image mode the next image peeks in from the side, so a carousel no longer looks like a single picture. The move and remove buttons appear only when the carousel is selected, and no longer shift the layout.

**New**
- **A log file for the desktop app.** **Help → Open Logs Folder** opens it; attach `main.log` when you report a problem. It records launches, crashes and hangs only: never your notes, their names or their text. It stays under about 2 MB.

**Quality**
- Typecheck clean; 3,034 unit tests, 47 desktop tests (12 skipped) and all 1,274 end-to-end tests pass.

## 1.0.0-rc.11: drawings get History, a weightless graph (2026-12-04)

The eleventh release candidate for Gumply 1.0.

**New**
- **Pen drawings have History.** When drawings on a page are erased or reduced, the earlier drawings are kept as a version, with the stroke count shown. **History → Drawings → Restore drawings** brings them back (and keeps the current drawings first, so it can be undone). Drawing versions follow the page through rename, move, Trash and restore, and a deleted page with only drawings is listed under Trash → Earlier versions of deleted pages.
- **Weightless graph.** A new **Weightless** switch in the graph panel's Forces: no pull to the centre, and the clusters float slowly across the view. Off by default; pinned dots stay put; it pauses when the graph is off screen and doesn't drift with reduced motion.

**Format**
- v1.6 (additive): drawing versions in `.gumply/history/<page>/ink/`, and the delete log `.gumply/delete-log.jsonl` (rc.10). Older Gumply versions ignore both.

**Quality**
- Typecheck clean; 3,014 unit tests, 32 desktop tests (12 skipped) and all 1,271 end-to-end tests pass.

## 1.0.0-rc.10: safer deletes, renames and restores (2026-12-04)

The tenth release candidate for Gumply 1.0.

**Fixed**
- **A renamed or moved page no longer leaves an empty folder behind.** If a page once had sub-pages (since deleted or moved out), renaming it or dragging it into another page left its old sub-page folder in place, so it looked as if the page had turned into a folder. The folder now always moves with the page, files and links inside it included. A move onto a folder that already exists is refused before anything changes.
- **Restoring a page from Trash brings its History back.** When a newer page of the same name had been made and moved away, a restored page came back with an empty History. Its versions are now reattached, and two pages of the same name never share versions.

**Changed**
- **Delete is no longer one click away from Rename.** The trash icon in the page header is gone; Delete is in the header's new "…" menu (keyboard: Enter opens it with focus on Delete). The Undo toast is unchanged.
- **Every delete is noted in `.gumply/delete-log.jsonl`:** when, which page, and from where (sidebar, menu, palette, keyboard, AI app…). No note text is written. It keeps the last 1,000 lines and is safe to delete.

**Quality**
- Typecheck clean; 3,002 unit tests, 32 desktop tests (12 skipped) and all 1,268 end-to-end tests pass.

## 1.0.0-rc.9: cleaner carousels (2026-12-02)

The ninth release candidate for Gumply 1.0.

**Changed**
- **Carousel images no longer sit on grey tiles:** each image is its own tile, and three fit at the usual editor width (two in narrower places such as columns, one when space is tight). Images keep their shape and are never cropped.
- **No scrollbar under a carousel:** the arrows, ←/→, swiping and the trackpad still scroll it.
- **The selected carousel outlines only the current image,** tight around the picture, instead of boxing every slot.

**Quality**
- A new end-to-end test picks a custom colour the way a real click does, so the rc.6/rc.7 colour bug can't come back unnoticed.
- Typecheck clean; 2,981 unit tests, 32 desktop tests (12 skipped) and all 1,263 end-to-end tests pass.

## 1.0.0-rc.8: custom colours fixed, carousels show several images (2026-12-02)

The eighth release candidate for Gumply 1.0.

**Fixed**
- **Custom text and background colours work.** Choosing a colour in **Custom colour…** did nothing: the colour box snapped back to its old value, so the picker handed back the previous colour. The chosen colour is now applied from both the toolbar and the right-click menu, and joins Recent colours.

**New**
- **Carousels show several images at once:** three in a wide carousel, two in a narrower one (for example inside columns), one when space is tight. The arrows and ←/→ move by one image, and the counter shows the range, e.g. `1–3 / 7`. When every image fits, there are no arrows.
- **Click an image in a carousel** to choose which one Move earlier, Move later and Remove act on; it gets an outline while the carousel is selected.

**Quality**
- Typecheck clean; 2,981 unit tests, 32 desktop tests (12 skipped) and all 1,262 end-to-end tests pass.

## 1.0.0-rc.7: gallery images from your vault, drag and drop (2026-12-02)

The seventh release candidate for Gumply 1.0.

**New**
- **Add gallery and carousel images from your vault.** The add button now opens a list of the vault's images; pick one or several and choose **Add selected**. **Upload from computer…** is still there for new files.
- **Drag and drop into galleries and carousels.** Drop image files from your computer onto a gallery or carousel to upload and add them. Drag an image that's already on the page into a gallery or carousel to move it there; it goes to the end, and one Undo puts it back.

**Fixed**
- **Images whose names contain brackets** (for example `photo [1].png`) stay inside their gallery or carousel after a reload, instead of turning it into a plain callout.
- **The graph toolbar** no longer jumps when you start typing a filter: on wide windows the filter box shrinks before the toolbar wraps.

**Quality**
- Typecheck clean; 2,981 unit tests, 32 desktop tests (12 skipped) and all 1,249 end-to-end tests pass.

## 1.0.0-rc.6: any text colour, safer galleries, Unpin all (2026-12-01)

The sixth release candidate for Gumply 1.0.

**New**
- **Any colour for text and backgrounds.** The colour menu keeps the preset colours and adds **Custom colour…** with a short row of recent colours, like the pen. A custom colour is written as plain HTML that Obsidian also shows (`<span style="color: #rrggbb;">`), and stays the same in light and dark themes.
- **Unpin all on the graph.** When pages are pinned, the graph's toolbar shows an **Unpin all (N)** button; Undo brings the pins back. The graph toolbar now fits every window width from 400 px up, in English and Russian.

**Fixed**
- **Adding a gallery or carousel never deletes anything.** Typing `/gallery` or `/carousel` inside columns replaced the whole column row, and after text, in a list or in a quote it removed that text or block. Now the block goes into the column, splits a line at the cursor, or goes right after the list, quote or callout, and it is still a gallery after a reload. A gallery written directly inside a column is now read as a gallery.
- **Typing in Japanese, Chinese or Korean on a selected gallery or carousel** lands after the block, and a cancelled composition leaves nothing behind.
- **Retry after a refused save** never writes an older copy of the page and shows "Saved"; the error stays until the newest text can be saved.

**Quality**
- Typecheck clean; 2,980 unit tests, 32 desktop tests (12 skipped) and all 1,244 end-to-end tests pass.

## 1.0.0-rc.5: safer formatting and safer image blocks (2026-12-01)

The fifth release candidate for Gumply 1.0. It fixes what the careful test of rc.4 found.

**Fixed**
- **An emoji can no longer be destroyed by formatting.** Applying bold, italic, strikethrough, highlight or a spoiler to an emoji right next to a word could save it as two broken characters. Formatting that Markdown can't write at that spot is now left off, and the text is kept exactly as typed. As a last safety net, Gumply refuses to save, and keeps your last good file, rather than ever write a broken character.
- **No stray `**` or `||`.** Formatting on punctuation or symbols right after a word (`?`, `…`, `—`, `»`, `€`, and in every script) no longer leaves a lone delimiter that showed up as text after a reload.
- **Typing right after a spoiler** no longer extends the spoiler.
- **Galleries and carousels:**
  - The arrow keys, Delete, Backspace and typing can no longer silently remove or move a picture.
  - Arrowing onto a block selects it. Delete removes the whole block, undoably. Typing goes to the next line.
  - A single click selects a gallery or carousel, and a double-click opens the picture in the viewer at the right place, even when the same picture appears twice.
  - "Turn into" gallery or carousel is greyed out on plain text.
  - In previews and PDF, a lone last carousel picture is no longer stretched.

**Quality**
- Typecheck clean; 2,962 unit tests, 32 desktop tests (12 skipped) and 1,224 of 1,225 end-to-end tests pass. The one failure is a sidebar performance test that timed out once and passed 5 of 5 on its own.

## 1.0.0-rc.4: image galleries and carousels (2026-12-01)

The fourth release candidate for Gumply 1.0. With it, every feature planned for 1.0 is in; from here on, only fixes until 1.0.0.

**New**
- **Gallery and carousel blocks.** `/gallery` puts several images into a grid of two to five columns; `/carousel` puts them in a row you scroll sideways, with arrows, a counter and `←`/`→`. Add images with the block's own button (several at once), remove one, or move it earlier or later. **Turn into** changes a run of images into a gallery or carousel, a gallery into a carousel and back, or a block back into separate images. Clicking an image opens it in the image viewer. The block's title shows above it, and HTML and PDF export print galleries as columns and carousels as wrapped rows.
- In the file, a block is an ordinary callout around image lines, `> [!gallery] Title` or `> [!carousel] Title`, so Obsidian and GitHub still show every image. Anything else stays a normal callout, written back exactly as it was.

**Changed:** an empty `> [!gallery]` or `> [!carousel]` callout now opens as an empty block, so text can't be typed inside it in Gumply.

**Quality**
- Typecheck clean; 2,947 unit tests, 32 desktop tests (12 skipped) and 1,198 of 1,198 end-to-end tests pass.

## 1.0.0-rc.3: spoilers and page backgrounds (2026-12-01)

The third release candidate for Gumply 1.0. It adds two things testers asked for and a few fixes.

**New**
- **Spoilers.** Hide words inside a sentence with `||hidden words||`: select text and press `Mod+Alt+S`, or use the **Spoiler** button in the formatting toolbar. A spoiler stays hidden until you click it or move the cursor into it, and hides again when you reload. For whole paragraphs, `/spoiler` inserts a closed `> [!spoiler]-` callout. A spoiler is a cosmetic hide, not encryption: the words stay in the plain file, search finds them, and export and print show them. Screen readers announce "Spoiler, hidden" until it's revealed.
- **Page backgrounds.** The page's **Background** button now offers eight soft gradients (Sunrise, Ocean, Forest, Dusk, Peach, Slate, Aurora, Meadow) and a custom gradient of two or three colours at any angle, next to the palette colours. Your choice previews live; Apply saves it. Backgrounds are a light wash, so text, links and drawings stay readable in light and dark themes. Export has an **Include the page background** option (on for HTML, off for PDF).

**Improved**
- **Undo in databases** waits for a cell that is still saving, and runs undo and redo strictly in order, so a quick Undo then Redo is never lost. If a cell takes too long to save, Gumply says so instead of waiting forever.
- **Select and Multi-select pickers** always close when asked, even when Enter is pressed the instant they open.

**Format:** spoilers and gradient backgrounds are additions to Gumply's file format (v1.5). Older Gumply versions, Obsidian and GitHub show `||text||` as text, a spoiler callout as a callout, and ignore the gradient value, and they keep every byte.

**Changed:** with *reduce transparency* or *more contrast* turned on in your system, page tints and backgrounds are not drawn.

**Quality**
- Typecheck clean; 2,927 unit tests, 32 desktop tests (12 skipped) and 1,186 of 1,186 end-to-end tests pass.

## 1.0.0-rc.2: fixes from the first test week, an image viewer and your own pen colours (2026-12-01)

The second release candidate for Gumply 1.0. It fixes everything serious found in rc.1 and adds a few things testers asked for.

**New**
- **Open images inside Gumply.** "Open image" in the Gallery or a page's menu, a double-click on an image, an image link or an image in the graph now opens a large viewer in the app. Zoom with the wheel, `+`, `-` and `0`; drag to pan; `←`/`→` step through the page's or the Gallery's images; `Esc` closes. **Open in system app** and **Go to page** are one click away.
- **Your own pen colours.** A **+** after the colour swatches (on pages and on whiteboards) opens a colour picker. Your last six custom colours stay as extra swatches. Very dark or very light picks get a faint halo where they would otherwise vanish against the theme.
- **Light or dark PDF.** The export dialog has a **Light / Dark** choice (Light by default, remembered).

**Fixed**
- **Multi-select cells:** a click and then Enter, or any Enter right after a picker opens, no longer adds or removes a value. A picker opened on an empty cell starts with nothing chosen, and it always closes when asked.
- **Untouched text keeps its exact spelling in more places:** one double space or tab no longer switches this off for the whole page, and untouched paragraphs inside quotes, lists and callouts now keep their bytes too. Multi-line paragraphs inside list items keep their own indents, as before.
- **Drawings:** an underline drawn a few pixels below a word stays with that word, including on the last line of a list item, quote or callout; deleting a paragraph no longer re-saves its underline over the next one.
- **PDF and HTML export:** a highlight or colour around a link or wiki link is shown as colour, not as raw `<span …>` code; `==highlights==` containing angle brackets stay highlighted.

**Quality**
- Typecheck clean; 2,905 unit tests, 32 desktop tests (12 skipped) and 1,166 of 1,167 end-to-end tests pass. The one failure is a known timing-sensitive undo test that passed 10 of 10 times on its own and in three repeats of its file.

## 1.0.0-rc.1: draw on your notes, a gallery of your images, and the road to 1.0 (2026-12-01)

The first release candidate for Gumply 1.0. It includes everything from 0.10.0. Please try it on your own notes and report anything that looks wrong; 1.0.0 follows once a week passes with no serious problems.

**New**
- **Draw on any note.** The pen and eraser at the bottom of a page (`P`, `E`, `Esc` to type again) draw over the text in the pen colours and three widths. Underlines and circles stay on their words when the text wraps, moves or is edited; other drawings stay with their paragraph. Ink has its own undo while the pen is on. Drawings are kept beside the note in the vault's `.gumply` folder, so the Markdown is untouched. Export and print leave drawings out in this version.
- **Shapes on notes:** rectangle, ellipse, diamond, triangle, star, line and arrow, in any pen colour, with an optional light **Fill**. Drag to draw; `Shift` keeps boxes square and snaps lines and arrows to 45°.
- **Whiteboards:** the pen gets colours and three widths, remembered between sessions; new shapes: triangle, star, hexagon and arrow, with their labels inside them.
- **Gallery:** **Gallery** in the sidebar (or `Ctrl/Cmd+K`) shows every image from your pages and page covers as a scrolling wall. Hover to see the page, click to open it at the image (a folded callout opens for it), or open the image itself. Search, folder, tag and sort filters; it follows your edits live and stays smooth with thousands of images. Nothing is written into your vault.
- **Link colour** in Settings: one colour for all links, from the palette, adjusted so every choice stays readable in light and dark themes. Until you pick one, links look as before.

**Improved**
- **Tables like a spreadsheet:** clicking a text or number cell selects it and typing replaces its value (Enter or a double-click edits it); clicking a Select, Multi-select or date cell opens its picker, and an Enter right after never changes the value.
- **Paste from Google Docs** brings headings in at the right level, keeps body text as paragraphs, and stays fast for long documents.
- **A new Calendar view** uses the database's own date property, or each page's creation date when it has none; **Delete view** can be undone without losing later changes to the view; `Esc` in a code block shows where the cursor went, and typing goes back into the code.
- **Untouched text keeps its exact spelling.** Editing one paragraph no longer rewrites how other paragraphs and headings are written (`__bold__` stays `__bold__`).
- A coloured link to a heading colours the heading part too, and a coloured address written in angle brackets keeps working.

**Fixed**
- **A page with unsaved changes is never deleted.** If its last save failed, deleting it is refused until it saves, so the Trash never holds older text than you wrote.
- Graph pins for pages that no longer exist are dropped, and the page count shows only live pages.

**Quality**
- Typecheck clean; 2,861 unit tests, 32 desktop tests (12 skipped) and 1,130 of 1,130 end-to-end tests pass.

## 0.10.0: databases of your own, and a graph you can shape (2026-11-30)

A feature release. It includes every fix from 0.9.1–0.9.8.

**New**
- **Databases:** **New database** makes a table you fill yourself, like a spreadsheet or a Notion database. Each row is an ordinary note in a folder next to it (`Team.base` and `Team/`), and Obsidian sees an ordinary Bases table. Add rows on the **Type a name…** row; move and edit with the arrows, Tab, Enter, Escape and Delete; `Shift`+arrows and `Ctrl/Cmd+C` copy a block. **+** adds a property (Text, Number, Checkbox, Date, Date & time, Select, Multi-select, List), and a column's header renames it, changes its type or deletes it from all rows.
- **Paste from a spreadsheet** (Excel, Google Sheets, Numbers, Notion): one value into the active cell, a block down and to the right with new rows, or a **preview** with headers, guessed types and a Select hint when pasting on the **Type a name…** row. **Import CSV…** opens the same preview.
- **Select and Multi-select:** coloured chips, a picker to choose or add an option, and **Edit options…** to rename, recolour, reorder or delete options in every row. A board grouped by a Select follows the options' order and colours.
- **Database undo and Trash:** `Ctrl/Cmd+Z` / `Ctrl/Cmd+Shift+Z` while the table is open (a paste is one step; an undo that would overwrite a newer outside change is refused). Deleting a database can move its rows to the Trash as one item. The sidebar shows the database, not its rows folder, unless you choose **Show rows in the sidebar**.
- **Several windows** (desktop app): **Open in new window**, `Ctrl/Cmd`+click on a sidebar row or a link, and **File → New Window**.
- **Image size:** drag an image's side handle (snaps to 25/50/75/100%, `Alt` for any width) or use `Shift+←/→`. Saved as Obsidian writes it (`![[pic.png|300]]`).
- **Paste from Word and Google Docs** keeps lists, nested ones too, and makes a title line a heading.
- **Markdown links** (`[the plan](Roadmap.md)`) count as links: they open, show in Linked from and the graph, and follow renames and moves.
- **Graph:** **Forces** sliders (Center, Repel, Link force, Link distance); drag a page to pin it, right-click to **Pin here** / **Unpin**; the 10 most used tags get distinct colours, listed in a **Legend**; the filter takes `tag:`, `path:`, `-word`, `OR` and `( )`, with **Show the rest** to dim instead of hide; the graph works from the keyboard and as a **List** of links.
- **Whiteboards:** **Align** and distribute for two or more objects, also with `Alt+Shift` and a letter.
- **Version history for database views:** History… in a view's ⋯ menu or `Ctrl/Cmd+K`.

**Improved**
- **Search:** `Ctrl/Cmd+K` finds pages by folder and tag words, ignores accents (`cafe` finds *Café ideas*), jumps to the matching text, and retries a query typed on the wrong keyboard layout.
- **Shortcuts work on non-Latin layouts** (e.g. Russian) by the key's position: `Ctrl/Cmd+K`, `Ctrl/Cmd+Shift+D`, `Ctrl/Cmd+S`, table undo, whiteboard tool letters and the graph's keys.
- **Editor:** the `/` menu matches whole names with spaces (`/page preview`) and `Esc` leaves the rest of the word alone (`/api/v1`); every text and background colour works on links.
- **Whiteboards:** frames always sit behind cards and arrows, smaller over bigger, as in Obsidian; **Add page…** uses a free spot; **Export as image…** is also in the sidebar menu and `Ctrl/Cmd+K`.
- **Database views:** a List filter's **has** matches a whole item; a List board keeps a column you empty.
- **Renames:** a name already taken in the folder (any letter case) is refused; a page's links to itself follow; a big rename no longer holds up other saves and finishes after a restart; a rename that a sync tool delivers in two parts is followed.
- **Trash:** restore messages say where a page went when its name was taken or its folder is gone, with **Open**; a restored page gets its history back.
- **Speed:** a big graph opens laid out the second time, lays out about twice as fast above 5,000 notes, and hides its lines while moving; hover names a page without slowing it; the sidebar redraws only changed rows.
- **Accessibility:** database menus and panels take the keyboard on opening; disabled buttons have readable contrast.

**Fixed**
- **Read-only files** are no longer replaced on save: the header says **Read-only file**, edits stay, and Gumply saves once the file is writable (**Retry** at once).
- Sidebar rename: after Enter or Escape the keyboard goes back to the row, and clicking into the page while renaming leaves you there. Escape in a property value cancels instead of saving.
- Editor: `→` leaves a code block at its end; no empty first line in a new code block; one space in pasted to-dos; `Ctrl/Cmd+End`/`Home` reach every page's end and start; blank lines in lists are kept; an image dragged between list items becomes an item.
- **Keep mine** after a rename keeps the rename's link changes; a database view inside a page asks **Keep mine** or **Reload** in place.
- A damaged Notion export fails as a whole, naming the file, and writes nothing; the delete question counts every sub-page.
- Narrow windows keep notices, chips, toolbars and dialog buttons on screen; shortcuts read `Ctrl+K` (not `CtrlK`) and `⌘B` on a Mac.

**Quality**
- Typecheck clean; 2,731 unit tests, 32 desktop tests (12 skipped) and 1,066 of 1,066 end-to-end tests pass.

## 0.9.8: a new property is never lost, and heading links come out right (2026-11-29)

A small fix release for 0.9.7, recommended for everyone on 0.9.

**Fixed**
- **A property added right after typing could be lost.** If you added a property a moment after typing in the page, or right after changing the page's icon, the property could vanish from the page and its file while the header still said "Saved". Now it is kept.
- **A stray letter in front of a heading link.** Typing `[[Page#` and the start of a heading quickly, then picking the heading while its list was still loading, could leave the last letter you typed in front of the link (`i[[Page#Heading]]`). Now the link replaces everything you typed, and a pick from a list that no longer matches what you typed changes nothing.

**Quality**
- Each fix has a test that fails on 0.9.7 and passes on 0.9.8; two release-branch tests were made stricter.

## 0.9.7: edits from other apps and sync tools are never written over (2026-11-27)

A fix release, recommended for everyone on 0.9, especially if you edit the same notes in another app or sync the vault between devices.

**Fixed**
- **A change made in another app could be written over.** When another app or a sync tool changed a page but left its file time as it was (or set an earlier one; some memory cards and USB drives keep times only to 2 seconds), Gumply didn't notice, and a save of yours from before that change wrote over it. Now a page you haven't touched shows the new text, and if you were typing you get "This page changed on disk" with **Reload** and **Keep mine**. Nothing is written over.
- **The same for property changes, whiteboards and database views,** including editing a cell in a database table. A renamed or moved page keeps this protection.
- **Other places that write to your pages check first too:** **Link** in "Unlinked mentions", renaming a tag across the vault, and the link updates a rename makes in other pages.
- **A folder that's deleted and made again is watched again** (sync tools, `git checkout`, Trash then restore), without restarting.
- **Restoring a page from the Trash never replaces another file** that another app saved with the same name a moment before; the restored page comes back as "Name 2".

## 0.9.6: renaming a page with sub-pages keeps its links (2026-11-26)

A fix release, recommended for everyone on 0.9.

**Fixed**
- **Renaming or moving a page that has sub-pages keeps the links into it.** Other pages' links to its sub-pages (`[[Page/Sub]]`), and to pictures and files in its folder (`![[Page/a.png|300]]`, also in tables, and Markdown forms), now follow the rename or move, as do the page's own links into its folder. The open page shows the updated links at once.
  - If you keep typing while such a rename runs and it updated links in the page itself, that text is saved in the page's History, and a notice with a **History** button says so. The cursor stays in the text.
- **Known limit:** keys typed in the very instant the page reloads after such a rename may not reach it. Nothing saved is lost.

## 0.9.5: links follow moved folders (2026-11-25)

A fix release, recommended for everyone on 0.9.

**Fixed**
- **Moving a folder keeps the links to the pictures and files in it.** Embeds (`![[Files/a.png|300]]`, also in tables), file links, Markdown-form pictures and links (`![pic](Files/a.png)`), and a page cover now follow the folder. Only the folder part of each link changes.
- **Moving a page deeper or shallower keeps its relative links to files elsewhere** (`![c](../Other/c.png)`), also when another app moved it. Links that already work are left as they are.
- **Yandex Disk conflict copies are recognised.** Files like `Name (копия с компьютера X).md` now show in Conflicts beside their original, instead of as duplicate pages.
- **A property value typed right after changing its type is no longer lost.**

## 0.9.4: links and pictures in tables (2026-11-25)

A fix release, recommended for everyone on 0.9, especially if your pages have tables with links or pictures.

**Fixed**
- **A link in a table now counts as a link.** In a table cell, a link with its own text is written `[[page\|Text]]`. Gumply opened it correctly, but the graph showed its page as "not created yet", backlinks missed it, and clicking that node made a new, empty page that came back after you deleted it. The link now counts in the graph, in backlinks and when a page is renamed; pictures and files in table cells too. An extra page made earlier can now be deleted for good.
- **Renaming a page no longer damages tables that link to it** (also inside a quote or a callout). A rename could split the link's cell, so the row showed broken and its other links disappeared from view. The link is now written back with its `\|`.
- **A picture alone in a table cell is no longer copied to the end of the page** on every save. Copies added by earlier versions aren't removed; delete them by hand. A picture alone in a cell with its width in the alt text (`![name|300](photo.png)`) shows at its natural size in the table; the file keeps the width.
- **More link forms find their page:** `[[Note.md]]`, names with decomposed letters (macOS), and Copy link on a title with square brackets.

## 0.9.3: lists with pictures stay intact (2026-11-25)

A fix release, recommended for everyone on 0.9.

**Fixed**
- **A list item that's just a picture is no longer rewritten.** In a list written the Obsidian way (`- ![A](a.png)` or `- ![[a.png]]`), saving any other edit on the page used to move the picture out of the list, split the list in two, and turn the rest of a numbered list into bullets. The picture now stays in its item, as in Obsidian, and the file keeps its bytes. Lists already split by an earlier version aren't repaired.
- **An update that failed to download no longer looks stuck.** Settings could keep showing "…is downloading" with no way to retry until a restart. It now shows the update as available, with the error, and Check now tries again.
- **On Linux (AppImage), updates no longer leave a copy behind.** The installed update's download (about 120 MB) stayed in the updater's cache; it's now removed, and a copy left by an earlier update is removed when 0.9.3 starts.

## 0.9.2: blocks move again (2026-11-25)

A fix release, recommended for everyone on 0.9.

**Fixed**
- **Dragging a block by ⋮⋮ straight up or down moves it again.** In 0.9, a block dragged by its handle straight up or down (the usual way) didn't move at all; only a drag that ended over the text worked. This affected every kind of block, not just images. An image block can now also be dragged by the image itself.
- **Databases imported from Notion:** "+ New" now adds the row to the database's own folder, so it shows in the table (before, it was created next to the database and vanished from view), and the source button shows that folder instead of "All pages".

## 0.9.1: big graphs open again (2026-11-24)

A fix release, recommended for everyone on 0.9.0.

**Fixed**
- **The graph of a large vault could freeze, sometimes for over a minute,** when it finished arranging. At some zoom levels the link lines came out a hair wider than one screen pixel, which is very slow to draw; they're now drawn just under one pixel, which looks the same. At high display scaling (200%), where in our tests large graphs stopped responding, links are now thinner.
- **A click right after start is no longer undone:** opening the graph or a page while Gumply was starting could be replaced by the startup page (Settings → On startup).

## 0.9.0: history, sync and speed (2026-11-24)

**New**
- **Version history:** History… in a page's ⋯ menu (or Cmd/Ctrl+K) lists earlier versions of a page or whiteboard, who changed it and when; preview, see changes, restore (undoable) or keep a version. Edits made outside Gumply and deleted pages keep their history too; Settings → Version history shows its size and clears old versions. History lives in `.gumply/history/` and never changes your notes.
- **Sync tools:** conflict copies from Syncthing, Dropbox, Nextcloud and Obsidian Sync are recognised and kept out of the page tree; **Compare** them side by side (text and whiteboards) and keep the page, the copy or both, with nothing lost. "Syncing changes…" shows while a sync tool is busy. Every file is written through a temporary file and renamed into place.
- **Updates:** the Windows installer and the Linux AppImage update themselves; each update is checked against the release's signed checksums before it installs. The `.deb` and macOS builds tell you about a new version. Settings → Updates and Help → Check for Updates….
- **Settings:** page font and width, and what opens on startup (last page, a chosen page, or today's daily note). Saved per device, never in the vault.
- **Command palette:** every action is in Cmd/Ctrl+K; type `>` for commands only, with their shortcuts.
- **User guide** in English and Russian (Help → User Guide).
- **Accessibility:** dialogs keep and return focus, the page list is one Tab stop with arrow keys, whiteboards work from the keyboard, editor menus are announced, and text contrast is 4.5:1 or better.
- **Speed on a 10,000-note vault:** outside edits show within a second, search answers in tens of milliseconds, backlinks and database views are 3–4× faster, big vaults open in about 2 s, the global graph no longer freezes the app while it arranges, and zooming a 1,000-object board is about 3× smoother.
- Obsidian whiteboards' text nodes are drawn as cards; display math renders in columns; the file format is documented in `docs/file-format.md`.

**Fixed**
- Saves: an untouched-but-rewritten file no longer blocks later saves with "Changed on disk"; no false "changed on disk" on FAT/exFAT drives or during a big rename; typing just before a rename, restore or conflict choice is kept; database view changes that meet an outside change offer Reload or Keep mine.
- Editor: a new line after bold, italic, colour or a link starts plain; `1. 1. 1.` lists aren't renumbered; dragging blocks into and out of lists works, and images, embeds and views move with ⋮⋮; image captions keep `|`, `*` and `&`; the `[[` menu closes when a link is complete.
- Gumply follows a note renamed by Obsidian or another app; Notion import keeps properties of rows whose title has `:` or `?`; spell-check follows the app's language; the browser version recovers by itself when the local server comes back.

**Known limits**
- On vaults of several thousand pages, the first graph open after a start can occasionally freeze the app for a while when its layout finishes; reopening it is fine. A fix is coming in 0.9.1.
- Above 5,000 notes the graph appears once it has settled (about 15–35 s on a slow laptop).

## 0.8.2: a safer save (2026-11-23)

A fix release, recommended for everyone on 0.8.

**Fixed**
- **A save could be lost when two programs saved the same note, board or database view at the same moment**, for example an AI app connected to Gumply, Obsidian or a sync tool saving in the same instant as Gumply. Gumply now always notices that the file changed in the meantime and never writes over it: the app offers **Reload** or **Keep mine** (with a backup), and an AI app is told and reads the page again.

## 0.8.1: AI apps on Windows (2026-11-22)

**Fixed**
- **Windows:** Claude Desktop and other AI apps can connect to Gumply. Before, `Gumply.exe --mcp` never answered and never exited.
- AI apps see Gumply's real version.
- Notion import: database board views are written in the order Obsidian uses, so Obsidian doesn't rewrite them when it opens them.
- Clearer AI-app messages and docs ("Settings → AI apps"; the AppImage needs no extra setting).

## 0.8.0: connect and move in (2026-11-22)

**New**
- **AI apps (MCP):** a built-in server lets Claude Code, Claude Desktop and other AI apps search, read and (if you allow it) write your notes. Read-only by default; every change goes into version history, can be undone, and is listed in Settings → AI apps, which gives you copy-paste setup snippets.
- **Import from Notion:** a Notion "Markdown & CSV" export becomes pages with their links, files and callouts; databases become pages with typed properties plus a table view (and a board where Notion had one), with a report of what was imported.
- **Export** a page as a self-contained HTML file or as PDF.
- **Links like Obsidian:** unlinked mentions with one-click linking; renaming a heading updates links to it; pages with the same name resolve from the linking note's folder; `[[Page#` lists headings; links in properties count in the graph and backlinks and follow renames; the `![[` menu offers any file in the vault.
- **Graph** filters and colour groups; an **outline** pane; **columns**; **math** (KaTeX) and **Mermaid** diagrams.
- Tags and aliases in any capitalisation, and a warning for tags Obsidian won't read.
- **Linux:** the AppImage no longer needs `libfuse2`, and the `.deb` keeps Chromium's sandbox.

**Improved**
- Files stay exactly as written in more cases: tabs, lazy quotes, nested quotes and indented first lines.
- The page menu, the settings gear, Russian wording, accessible names and a licences window.

## 0.7.2: Markdown links stay as written (2026-11-22)

**Fixed**
- Saving a note no longer breaks Markdown links to files and notes in the vault (`[doc](Files/report.pdf)` used to become plain text). Titles, anchors, paths with spaces, reference-style links and linked images are kept exactly as written.
- Links the editor can't open (`obsidian://`, `zotero://`, empty ones) are kept as written and shown as text.
- Clicking a Markdown link to a note opens it in Gumply.
- **Safety:** `//host` links no longer open an outside site, and `javascript:`, `data:` and `vbscript:` links are never clickable.

## 0.7.1: escapes stay as written (2026-11-22)

**Fixed**
- Backslash escapes you didn't touch (`\*`, `\_`, `\#`, `\[`, `\$`, LaTeX spacing like `a\,b`) are kept exactly as written; a save used to strip them.
- Typed `*` and `_` are escaped only where they could turn into emphasis, so `snake_case` stays clean.

## 0.7.0: organise (2026-11-22)

**New**
- **Properties** under the page title (text, list, number, checkbox, date, date and time, tags, aliases), stored as frontmatter with Obsidian's types, with a date picker in your language.
- **Database views** as Obsidian Bases `.base` files: Table (sort, filter, group, edit in place), Kanban, Cards, List and Calendar; embeddable in pages.
- **Templates and daily notes**, compatible with Obsidian's settings.
- **Tags pane**, and renaming a tag everywhere.
- **Text and background colours**, and a **page cover** and **page background colour** (Banners plugin covers are shown and never rewritten).
- Obsidian image links resolve anywhere in the vault.
- **Russian** for the whole interface, desktop menus and demo vault, plus a guide to adding languages.

**Improved**
- A save never changes what you didn't edit: blank lines, line breaks, list markers and numbers, all heading levels, and properties Gumply would otherwise add.
- Narrow windows, sidebar titles, large folders, quitting with slow saves, and the first page of a vault.

## 0.6.0: Notion blocks and boards everywhere (2026-11-21)

**New**
- **Callouts and toggles**, with Obsidian's syntax and colours.
- **Whiteboards inside pages** (`![[Board.canvas]]`), live and resizable.
- **Trash:** search, restore (to the original place or the top level), delete forever, empty. Obsidian's own `.trash` files are never touched.
- **Board templates**, and **PNG and SVG export** of boards.
- **Selection toolbar and right-click menu** in the editor: bold, italic, highlight, links with page search, Turn into, block actions, Copy link to heading.
- **Plain folders:** Obsidian vaults keep their folder structure.
- Sidebar right-click menus, Duplicate, Copy link, tag chips; desktop settings survive relaunches.

**Fixed**
- Typing just before a reload, close or quit could be lost.
- A false "changed on disk" on plain notes.

## 0.5.0: the desktop app (2026-11-20)

**New**
- **Desktop app** for Linux (`.AppImage`, `.deb`), Windows (setup `.exe`) and macOS (`.dmg`/`.zip`, Apple silicon and Intel). It opens any folder of Markdown notes, including an Obsidian vault, remembers recent folders, and keeps everything as plain files. A new empty folder gets a short demo; a folder with files is opened untouched.
- **Safe by default:** the built-in server listens on your computer only, the window is sandboxed, and only documents open from the vault.

**Improved**
- Search finds phrases across formatting and links.
- Whiteboards: simpler drawing far zoomed out, handles that stay easy to hit, small cards that drag instead of resizing.
- Edits made in other apps right after a Gumply save are always picked up.

## 0.4.1: faster big boards (2026-11-20)

- Zooming big boards no longer stalls, and big selections move as one block.
- A label on a short arrow sits beside it instead of covering it.
- Clearer upload error messages.

## 0.4.0: whiteboards (2026-11-20)

**New**
- **Whiteboards in the page tree**, like Miro: stickies, text, shapes, frames, a pen, images and files; connectors with labels; Markdown and `[[links]]` in stickies; live page cards dragged from the sidebar; copy/paste, colours, undo and redo.
- Boards appear in the graph, "Linked from" and search, and follow page renames.
- **Plain files:** each board is a `.canvas` file in Obsidian's open JSON Canvas format; boards open in Obsidian and Obsidian's boards open in Gumply. Edits made outside are never silently lost.

**Improved**
- The web app works on any port; the graph no longer snaps back while fitting; a calm "Reload" message after an update.

## 0.3.0: Notion blocks and speed (2026-11-20)

**New**
- **Editable tables**, like Notion, still saved as plain Markdown tables.
- **Code blocks** with a language picker, highlighting and a Copy button.
- Images inside a line of text stay inline; web images can be saved into the vault.

**Improved**
- About 30% less to download, and pages show sooner in big vaults.
- **Security:** the local server listens on your computer only, and other websites can't read or change your notes.

## 0.2.0: quality pass (2026-11-20)

**Improved**
- **Notion-style blocks:** a hover gutter with **+** and **⋮⋮** (drag, turn into, duplicate, delete), and Notion typography.
- Empty lines are kept; emoji suggestions and picker; images and files by paste, drop or `/image`; pasted tables become tables.
- **Your files:** notes are preserved byte for byte when edited; file names follow page titles; links work in Obsidian; image links are relative to the note; edits made outside Gumply are never overwritten.
- **Graph:** always fitted, Obsidian's look, fast at 1,000 pages.
- Collapsible sidebar, phone-width layout, a welcome page on first run.

## 0.1.0: first release (2026-11-20)

Nested pages, a block editor with a `/` menu, `[[wikilinks]]` with "Linked from" and links updated on rename, a global and local graph, Cmd/Ctrl+K search, dark mode, a first-run demo and a `?` shortcuts overlay. Notes are plain Markdown files in a folder.
