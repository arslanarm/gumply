import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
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

  it("refuses a page too large for the quadratic diff, quickly", () => {
    const lines = Array.from({ length: 20_000 }, (_, index) => `line ${index}`);
    const base = `${lines.join("\n")}\n`;
    const local = `${["line 0 edited", ...lines.slice(1)].join("\n")}\n`;
    const remote = `${[...lines.slice(0, -1), "last edited"].join("\n")}\n`;
    const started = performance.now();
    const result = mergePage(B(base), B(local), B(remote));
    expect(performance.now() - started).toBeLessThan(2_000);
    // Either a normal merge (prefix/suffix trim makes journals cheap) or a
    // clean refusal; never a crash or an unbounded allocation.
    if (result.ok) {
      const out = text(result.bytes);
      expect(out).toContain("line 0 edited");
      expect(out).toContain("last edited");
    }
  });

  it("refuses invalid UTF-8 instead of writing U+FFFD", () => {
    const base = "one\ntwo\nthree\n";
    const local = new Uint8Array([...B("ONE\ntwo\nthree\n"), 0xff]);
    const remote = B("one\ntwo\nTHREE\n");
    expect(mergePage(B(base), local, remote)).toEqual({ ok: false });
  });

  it("treats touching hunks as a conflict", () => {
    const base = "a\nb\n";
    const local = "a\nX\nb\n"; // insert after a
    const remote = "A\nb\n"; // replace a
    expect(mergePage(B(base), B(local), B(remote))).toEqual({ ok: false });
  });

  it("merges a CRLF device with an LF device editing other lines", () => {
    const base = "one\r\ntwo\r\nthree\r\n";
    const local = "ONE\r\ntwo\r\nthree\r\n";
    const remote = "one\ntwo\nTHREE\n";
    const result = mergePage(B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (result.ok) expect(text(result.bytes)).toBe("ONE\r\ntwo\r\nTHREE\r\n");
  });

  it("keeps Cyrillic and emoji byte-exact when the other side edits elsewhere", () => {
    const base = "Привет 👋\nsecond\nthird\n";
    const local = "Привет 👋 изменено\nsecond\nthird\n";
    const remote = "Привет 👋\nsecond\nTHIRD\n";
    const result = mergePage(B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (result.ok) expect(text(result.bytes)).toBe("Привет 👋 изменено\nsecond\nTHIRD\n");
  });

  it("treats adjacent replacements as a conflict", () => {
    expect(mergePage(B("a\nb\nc\n"), B("A\nb\nc\n"), B("a\nB\nc\n"))).toEqual({ ok: false });
  });

  it("keeps an R-only frontmatter comment verbatim while L edits the body", () => {
    const base = "---\n# keep R's comment\ntitle: Note\n---\n\nbody\n";
    const local = "---\n# keep R's comment\ntitle: Note\n---\n\nbody local\n";
    const remote = "---\n# R changed this comment\ntitle: Note\n---\n\nbody\n";
    const result = mergePage(B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(text(result.bytes)).toContain("# R changed this comment");
      expect(text(result.bytes)).toContain("body local");
    }
  });

  it("keeps a frontmatter block added by R verbatim (comment included) when L edits the body", () => {
    const base = "body\n";
    const local = "body local\n";
    const remote = "---\n# added by R\ntitle: Note\n---\n\nbody\n";
    const result = mergePage(B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (result.ok) {
      const out = text(result.bytes);
      expect(out).toContain("---\n# added by R\ntitle: Note\n---\n");
      expect(out).toContain("body local");
    }
  });

  it("conflicts on adjacent lines inside a frontmatter block list", () => {
    const base = "---\ntags:\n  - a\n  - b\n---\n\nbody\n";
    const local = "---\ntags:\n  - A\n  - b\n---\n\nbody\n";
    const remote = "---\ntags:\n  - a\n  - B\n---\n\nbody\n";
    expect(mergePage(B(base), B(local), B(remote))).toEqual({ ok: false });
  });

  it("conflicts on adjacent lines inside a frontmatter block scalar", () => {
    const base = "---\nnotes: |\n  one\n  two\n---\n\nbody\n";
    const local = "---\nnotes: |\n  ONE\n  two\n---\n\nbody\n";
    const remote = "---\nnotes: |\n  one\n  TWO\n---\n\nbody\n";
    expect(mergePage(B(base), B(local), B(remote))).toEqual({ ok: false });
  });

  it("merges different YAML lines and conflicts on the same YAML line", () => {
    const base = "---\ntitle: Note\nicon: 📝\n---\n\nbody\n";
    const local = "---\ntitle: Local\nicon: 📝\n---\n\nbody\n";
    const remote = "---\ntitle: Note\nicon: 🌟\n---\n\nbody\n";
    const merged = mergePage(B(base), B(local), B(remote));
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      const out = text(merged.bytes);
      expect(out).toContain("title: Local");
      expect(out).toContain("icon: 🌟");
    }
    expect(
      mergePage(
        B(base),
        B("---\ntitle: A\nicon: 📝\n---\n\nbody\n"),
        B("---\ntitle: B\nicon: 📝\n---\n\nbody\n"),
      ),
    ).toEqual({ ok: false });
  });

  it("keeps the bit-for-bit properties on the real format fixture corpus", () => {
    const dir = join(process.cwd(), "packages/core/test/fixtures/notion/databases.expected/Notion import/Private & Shared/Projects/People");
    const notes = readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .slice(0, 6)
      .map((name) => readFileSync(join(dir, name), "utf8"));
    expect(notes.length).toBeGreaterThan(0);
    for (const base of notes) {
      for (const other of notes) {
        const a = mergePage(B(base), B(base), B(other));
        expect(a.ok).toBe(true);
        if (a.ok) expect(text(a.bytes)).toBe(other);
        const b = mergePage(B(base), B(other), B(base));
        expect(b.ok).toBe(true);
        if (b.ok) expect(text(b.bytes)).toBe(other);
      }
    }
  });
});

describe("`updated:` changed on both sides", () => {
  const note = (updated: string, body: string, extra = "tags: []") => `---\n${extra}\nupdated: ${updated}\ncreated: 2026-01-01\n---\n\n${body}\n`;
  const [t0, t1, t2] = ["2026-12-11T10:00:00.000Z", "2026-12-11T10:01:00.000Z", "2026-12-11T10:02:00.000Z"];
  const merged = (base: string, local: string, remote: string) => {
    const result = mergePage(B(base), B(local), B(remote));
    return result.ok ? text(result.bytes) : null;
  };

  it("the later date wins, whichever side has it", () => {
    expect(merged(note(t0, "x"), note(t1, "x"), note(t2, "x"))).toBe(note(t2, "x"));
    expect(merged(note(t0, "x"), note(t2, "x"), note(t1, "x"))).toBe(note(t2, "x"));
  });

  it("the only side that changed it wins, even with an earlier date", () => {
    expect(merged(note(t1, "One.\n\nTwo.\n\nThree."), note(t1, "One, B.\n\nTwo.\n\nThree."), note(t0, "One.\n\nTwo.\n\nThree, A.", "tags: [a]")))
      .toBe(note(t0, "One, B.\n\nTwo.\n\nThree, A.", "tags: [a]"));
    expect(merged(note(t1, "One.\n\nTwo.\n\nThree."), note(t0, "One, B.\n\nTwo.\n\nThree.", "tags: [b]"), note(t1, "One.\n\nTwo.\n\nThree, A.")))
      .toBe(note(t0, "One, B.\n\nTwo.\n\nThree, A.", "tags: [b]"));
  });

  it("takes a plain or quoted date, and only a whole, real one with a zone for its time", () => {
    for (const good of ["2026-12-12", '"2026-12-12"', "'2026-12-12T00:00Z'"]) expect(merged(note(t0, "x"), note(good, "x"), note(t2, "x"))).toBe(note(good, "x"));
    for (const bad of ["2026-12-12 (reviewed by Ada)", "2026-02-31", "2026-02-31T10:00:00Z", "2026-12-12T10:00:00", "2026-12-12 10:00", "\"2026-12-12'", "2026-12-12 # why"]) {
      expect(merged(note(t0, "x"), note(bad, "x"), note(t2, "x")), bad).toBeNull();
    }
  });

  it("compares two plain dates by day, and a plain date with a time only across days", () => {
    const pair = (a: string, b: string) => [merged(note(t0, "x"), note(a, "x"), note(b, "x")), merged(note(t0, "x"), note(b, "x"), note(a, "x"))];
    expect(pair("2026-12-12", "2026-12-13")).toEqual([note("2026-12-13", "x"), note("2026-12-13", "x")]);
    expect(pair("2026-12-10", t2)).toEqual([note(t2, "x"), note(t2, "x")]);
    // The day as written: this moment is still December 11 in UTC.
    expect(pair("2026-12-11", "2026-12-12T01:00:00+03:00")).toEqual([note("2026-12-12T01:00:00+03:00", "x"), note("2026-12-12T01:00:00+03:00", "x")]);
    expect(pair("2026-12-11", t2)).toEqual([null, null]);
  });

  it("compares moments, not text", () => {
    expect(merged(note(t0, "x"), note("2026-12-11T12:30:00+03:00", "x"), note(t1, "x"))).toBe(note(t1, "x"));
  });

  it("edits of different paragraphs merge, and so does a property next to it", () => {
    const block = "tags:\n  - new";
    expect(merged(note(t0, "One.\n\nTwo.\n\nThree."), note(t1, "One, B.\n\nTwo.\n\nThree."), note(t2, "One.\n\nTwo.\n\nThree, A.", block)))
      .toBe(note(t2, "One, B.\n\nTwo.\n\nThree, A.", block));
  });

  it("the same paragraph or the same other property still conflicts", () => {
    expect(merged(note(t0, "x"), note(t1, "mine"), note(t2, "theirs"))).toBeNull();
    expect(merged(note(t0, "x"), note(t1, "x", "tags: [a]"), note(t2, "x", "tags: [b]"))).toBeNull();
  });

  it("a value that isn't a date, or a second `updated:` line, conflicts as before", () => {
    expect(merged(note(t0, "x"), note("soon", "x"), note(t2, "x"))).toBeNull();
    expect(merged(note(t0, "x"), note(`${t1}\nupdated: ${t1}`, "x"), note(t2, "x"))).toBeNull();
  });

  it("the same large rewrite on both sides needs no diff", () => {
    const long = (word: string) => Array.from({ length: 2500 }, (_, index) => `${word} ${index}`).join("\n");
    expect(merged(note(t0, long("old")), note(t1, long("new")), note(t2, long("new")))).toBe(note(t2, long("new")));
  });
});
