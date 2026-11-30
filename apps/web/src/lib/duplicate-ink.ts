/**
 * Duplicate a note's ink with the note (#u5biwz4b): the copy carries the same
 * drawing as its Markdown. Best effort only — a missing or unreadable sidecar
 * must never fail the duplicate itself.
 */
import type { PageId, PageInkDocument } from "@gumply/core";

export interface InkIO {
  ink: (id: PageId) => Promise<PageInkDocument>;
  saveInk: (id: PageId, ink: PageInkDocument) => Promise<unknown>;
}

/** Copy `from`'s ink to `to`; true when there was ink and it was saved. */
export async function copyInkForDuplicate(io: InkIO, from: PageId, to: PageId): Promise<boolean> {
  try {
    const ink = await io.ink(from);
    if (ink.strokes.length === 0) return false;
    await io.saveInk(to, ink);
    return true;
  } catch {
    return false;
  }
}
