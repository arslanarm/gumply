import { describe, expect, it } from "vitest";
import { mergePage } from "../../../src/sync/engine/merge-page.js";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { ignoreBOM: true });
const B = (text: string) => enc.encode(text);
const text = (bytes: Uint8Array) => dec.decode(bytes);

const CORPUS = [
  "# Title\n\nBody line.\n",
  "---\ntitle: Note\n---\n\nBody after frontmatter.\n",
  "---\ntags:\n  - alpha\n  - beta\n---\nВступление.\n\n😀 emoji line\n",
  "\uFEFF---\r\ntitle: CRLF\r\n---\r\n\r\nCRLF body\r\n",
  "---\nicon: 📝\ntitle: Café\n---\n\nТекст с кириллицей и emoji 🎉.\n",
];

describe("page merge properties", () => {
  it("merge(B, B, X) = X and merge(B, X, B) = X byte for byte", () => {
    for (const base of CORPUS) {
      for (const other of CORPUS) {
        const a = mergePage(B(base), B(base), B(other));
        expect(a.ok).toBe(true);
        if (a.ok) expect(text(a.bytes)).toBe(other);
        const b = mergePage(B(base), B(other), B(base));
        expect(b.ok).toBe(true);
        if (b.ok) expect(text(b.bytes)).toBe(other);
      }
    }
  });

  it("merges disjoint line edits", () => {
    const base = "one\ntwo\nthree\nfour\n";
    const local = "ONE\ntwo\nthree\nfour\n";
    const remote = "one\ntwo\nthree\nFOUR\n";
    const result = mergePage(B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (result.ok) expect(text(result.bytes)).toBe("ONE\ntwo\nthree\nFOUR\n");
  });

  it("fails when the same line is edited differently", () => {
    const base = "one\ntwo\nthree\n";
    const result = mergePage(B(base), B("one\nLOCAL\nthree\n"), B("one\nREMOTE\nthree\n"));
    expect(result).toEqual({ ok: false });
  });

  it("merges different frontmatter keys and fails the same key changed differently", () => {
    const base = "---\ntitle: Note\nicon: 📝\n---\n\nBody\n";
    const local = "---\ntitle: Local title\nicon: 📝\n---\n\nBody\n";
    const remote = "---\ntitle: Note\nicon: 🌟\n---\n\nBody\n";
    const merged = mergePage(B(base), B(local), B(remote));
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(text(merged.bytes)).toContain("title: Local title");
      expect(text(merged.bytes)).toContain("icon: 🌟");
    }

    const conflict = mergePage(
      B(base),
      B("---\ntitle: A\nicon: 📝\n---\n\nBody\n"),
      B("---\ntitle: B\nicon: 📝\n---\n\nBody\n"),
    );
    expect(conflict).toEqual({ ok: false });
  });

  it("keeps the BOM, CRLF and final newline from the local side", () => {
    const base = "\uFEFF---\r\ntitle: Note\r\n---\r\n\r\none\r\ntwo\r\n";
    const local = "\uFEFF---\r\ntitle: Local\r\n---\r\n\r\none\r\ntwo\r\n";
    const remote = "\uFEFF---\r\ntitle: Note\r\n---\r\n\r\none\r\nTWO\r\n";
    const result = mergePage(B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = text(result.bytes);
    expect(out.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(out).toContain("title: Local\r\n");
    expect(out).toContain("one\r\nTWO\r\n");
    expect(out.endsWith("\r\n")).toBe(true);
  });

  it("keeps Cyrillic and emoji byte-exact when the other side edits elsewhere", () => {
    const base = "Привет 👋\nsecond\n";
    const local = "Привет 👋 изменено\nsecond\n";
    const remote = "Привет 👋\nSECOND\n";
    const result = mergePage(B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (result.ok) expect(text(result.bytes)).toBe("Привет 👋 изменено\nSECOND\n");
  });
});
