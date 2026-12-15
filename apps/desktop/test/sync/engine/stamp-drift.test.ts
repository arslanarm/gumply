/**
 * #5vjgzpbb: "only the reader's own `updated:` stamp differs" is decided by the frontmatter's
 * structure. Every other difference keeps the page a change of its own (a conflict copy for a reader).
 */
import { describe, expect, it } from "vitest";
import { onlyUpdatedStampDiffers } from "../../../../../packages/sync-engine/src/stamp-drift.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const page = (updated: string, { title = "Plan", body = "Body.\n", extra = "" } = {}) =>
  `---\ntitle: ${title}\ntags: []\ncreated: 2026-12-01T00:00:00.000Z\nupdated: ${updated}\n${extra}---\n\n${body}`;
const BASE = page("2026-12-13T04:08:26.207Z");
const STAMPED = page("2026-12-13T04:08:26.210Z");
const differs = (base: string, local: string) => onlyUpdatedStampDiffers(bytes(base), bytes(local));

describe("onlyUpdatedStampDiffers", () => {
  it("is true when the `updated:` value is the only difference", () => {
    expect(differs(BASE, STAMPED)).toBe(true);
    // Quoted, as another app may write it.
    expect(differs(BASE, BASE.replace("updated: 2026-12-13T04:08:26.207Z", 'updated: "2026-12-14T00:00:00Z"'))).toBe(true);
  });

  it("is false for the same bytes (nothing to heal)", () => {
    expect(differs(BASE, BASE)).toBe(false);
  });

  it("is false when a body byte differs too", () => {
    expect(differs(BASE, page("2026-12-13T04:08:26.210Z", { body: "Body!\n" }))).toBe(false);
    expect(differs(BASE, page("2026-12-13T04:08:26.207Z", { body: "Body!\n" }))).toBe(false);
    expect(differs(BASE, `${STAMPED}\n`)).toBe(false);
  });

  it("is false when another frontmatter key differs, or one is added", () => {
    expect(differs(BASE, page("2026-12-13T04:08:26.210Z", { title: "Plans" }))).toBe(false);
    expect(differs(BASE, page("2026-12-13T04:08:26.207Z", { title: "Plans" }))).toBe(false);
    expect(differs(BASE, page("2026-12-13T04:08:26.210Z", { extra: "icon: x\n" }))).toBe(false);
  });

  it("is false when the frontmatter can't be read as one", () => {
    // No closing fence: the whole file is the body.
    const open = (updated: string) => `---\ntitle: Plan\nupdated: ${updated}\n\nBody.\n`;
    expect(differs(open("1"), open("2"))).toBe(false);
    expect(differs(BASE, open("2"))).toBe(false);
    // No frontmatter at all.
    expect(differs("updated: 1\n", "updated: 2\n")).toBe(false);
    // Not UTF-8.
    expect(onlyUpdatedStampDiffers(bytes(BASE), new Uint8Array([...bytes(STAMPED), 0xff]))).toBe(false);
  });

  it("is false when the changed line isn't the `updated` key", () => {
    expect(differs(BASE, BASE.replace("created: 2026-12-01T00:00:00.000Z", "created: 2026-12-02T00:00:00.000Z"))).toBe(false);
    expect(differs(BASE, BASE.replace("updated: 2026-12-13T04:08:26.207Z", "Updated: 2026-12-13T04:08:26.210Z"))).toBe(false);
    expect(differs(BASE, BASE.replace("updated: 2026-12-13T04:08:26.207Z", "updated: 2026-12-13T04:08:26.210Z # mine"))).toBe(true);
    // Two lines changed, one of them the stamp.
    expect(differs(BASE, STAMPED.replace("tags: []", "tags: [a]"))).toBe(false);
  });

  it("is false when the changed line is a body line that reads like the stamp (#be2fiifc)", () => {
    // The frontmatter is identical; only the person's own body text changed.
    const X = "2026-12-13T04:08:26.207Z";
    expect(differs(page(X, { body: "updated: 1\n" }), page(X, { body: "updated: 2\n" }))).toBe(false);
    expect(differs(page(X, { body: "Intro.\n\nupdated: 1\n" }), page(X, { body: "Intro.\n\nupdated: 2\n" }))).toBe(false);
  });

  it("is false when a line ending or a BOM differs", () => {
    expect(differs(BASE, STAMPED.replace(/\n/g, "\r\n"))).toBe(false);
    expect(differs(BASE, STAMPED.replace("updated: 2026-12-13T04:08:26.210Z\n", "updated: 2026-12-13T04:08:26.210Z\r\n"))).toBe(false);
    expect(differs(BASE, `\uFEFF${STAMPED}`)).toBe(false);
    // CRLF on both sides is fine: only the stamp differs.
    expect(differs(BASE.replace(/\n/g, "\r\n"), STAMPED.replace(/\n/g, "\r\n"))).toBe(true);
  });
});
