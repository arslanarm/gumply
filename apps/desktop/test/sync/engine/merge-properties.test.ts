/**
 * #kzkvfbg7: a page held by a live session takes another device's properties while live. Per key,
 * three ways: a key only the server changed is taken, one only this file changed is kept, and both
 * changing it keeps this file's (counted). `updated:` takes the later one. The text after the
 * properties is this file's, byte for byte.
 */
import { describe, expect, it } from "vitest";
import { mergeProperties } from "@gumply/sync-engine/merge-properties";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { ignoreBOM: true });
const page = (yaml: string | null, body = "First line.\n\nSecond line. typed \n") => (yaml === null ? body : `---\n${yaml}\n---\n\n${body}`);
const merge = (base: string, local: string, remote: string) => {
  const result = mergeProperties(enc.encode(base), enc.encode(local), enc.encode(remote));
  return result.ok ? { text: dec.decode(result.bytes), conflicts: result.conflicts } : result;
};

describe("mergeProperties", () => {
  it("takes a key only the server changed (a rename's title), and keeps the text exactly", () => {
    const base = page("title: Ren 0\ntags: []");
    const local = page("title: Ren 0\ntags: []", "First line.\n\nSecond line. typed here \n");
    const remote = page("title: Renamed\ntags: []", "First line.\n\nSecond line.\n");
    expect(merge(base, local, remote)).toEqual({ text: page("title: Renamed\ntags: []", "First line.\n\nSecond line. typed here \n"), conflicts: 0 });
  });

  it("keeps a key only this file changed", () => {
    expect(merge(page("title: A\ntags: []"), page("title: A\ntags:\n  - mine"), page("title: B\ntags: []"))).toEqual({ text: page("title: B\ntags:\n  - mine"), conflicts: 0 });
  });

  it("keeps this file's value when both changed a key, and counts it", () => {
    expect(merge(page("title: A"), page("title: Mine"), page("title: Theirs"))).toEqual({ text: page("title: Mine"), conflicts: 1 });
  });

  it("adds a key the server added, and drops one the server removed that this file didn't change", () => {
    expect(merge(page("title: A\nold: 1"), page("title: A\nold: 1"), page("title: A\nicon: 📄"))).toEqual({ text: page("title: A\nicon: 📄"), conflicts: 0 });
  });

  it("gives a file without properties the server's, and leaves the text as it is", () => {
    expect(merge(page(null), page(null, "Typed \n"), page("title: Renamed"))).toEqual({ text: page("title: Renamed", "Typed \n"), conflicts: 0 });
  });

  it("takes the later updated: when both changed it", () => {
    const base = page("title: A\nupdated: 2026-12-14T10:00:00.000Z");
    const local = page("title: A\nupdated: 2026-12-14T10:05:00.000Z");
    const remote = page("title: B\nupdated: 2026-12-14T10:07:00.000Z");
    expect(merge(base, local, remote)).toEqual({ text: page("title: B\nupdated: 2026-12-14T10:07:00.000Z"), conflicts: 0 });
    expect(merge(base, page("title: A\nupdated: 2026-12-14T10:09:00.000Z"), remote)).toEqual({ text: page("title: B\nupdated: 2026-12-14T10:09:00.000Z"), conflicts: 0 });
  });

  it("keeps the line endings and the BOM of this file", () => {
    const local = "﻿---\r\ntitle: A\r\n---\r\n\r\nText \r\n";
    expect(merge("---\ntitle: A\n---\n\nText\n", local, "---\ntitle: B\n---\n\nText\n")).toEqual({ text: "﻿---\r\ntitle: B\r\n---\r\n\r\nText \r\n", conflicts: 0 });
  });

  it("can't be merged when any side's properties can't be read", () => {
    const good = page("title: A");
    for (const bad of [page("title: A\n: nokey"), page("title: A\ntitle: twice"), page("  indented: first"), "---\ntitle: A\nno closing fence\n"]) {
      expect(merge(bad, good, good)).toEqual({ ok: false });
      expect(merge(good, bad, page("title: B"))).toEqual({ ok: false });
      expect(merge(good, good, bad)).toEqual({ ok: false });
    }
    expect(mergeProperties(enc.encode(good), new Uint8Array([0xff, 0xfe]), enc.encode(good))).toEqual({ ok: false });
  });

  it("keeps a list or a block value as one key", () => {
    const base = page("title: A\ntags:\n  - one\n  - two");
    expect(merge(base, base, page("title: B\ntags:\n  - one\n  - two\n  - three"))).toEqual({ text: page("title: B\ntags:\n  - one\n  - two\n  - three"), conflicts: 0 });
  });
});
