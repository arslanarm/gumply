import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCanvas, serializeCanvas } from "@gumply/core";
import { mergeByKind } from "../../../src/sync/engine/merge-by-kind.js";
import type { FileKind } from "../../../src/sync/engine/types.js";

const enc = new TextEncoder();
const B = (text: string) => enc.encode(text);
const bytes = (relative: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(relative, import.meta.url))));
const text = (value: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(value);

const CANVAS = ["obsidian-basic.canvas", "obsidian-empty.canvas", "gumply-extras.canvas"].map(
  (name) => bytes(`../../../../../packages/core/test/fixtures/canvas/${name}`),
);
const BASE = [
  "../../../../../packages/core/test/fixtures/bases/all-settings.obsidian-1.14.4.base",
  "../../../../../packages/core/test/fixtures/bases/with-calendar.after-obsidian-edit.base",
  "../../../../../apps/server/test/fixtures/obsidian-1.14.4/People.base",
].map((path) => bytes(path));
const fixture = (name: string) => bytes(`../../fixtures/sync-merge/${name}`);

interface Corpus {
  name: string;
  kind: FileKind;
  path?: string;
  docs: Uint8Array[];
}

const CORPORA: Corpus[] = [
  { name: "board", kind: "board", docs: CANVAS },
  { name: "base", kind: "base", docs: BASE },
  { name: "ink", kind: "ink", docs: [fixture("ink-a.json"), fixture("ink-b.json")] },
  { name: "graph", kind: "settings", path: ".gumply/graph.json", docs: [fixture("graph-a.json"), fixture("graph-b.json")] },
  { name: "types", kind: "settings", path: ".gumply/types.json", docs: [fixture("types-a.json"), fixture("types-b.json")] },
  { name: "dismissed", kind: "settings", path: ".gumply/sync-dismissed.json", docs: [fixture("dismissed-a.json"), fixture("dismissed-b.json")] },
  { name: "rename", kind: "settings", path: ".gumply/rename-pending.json", docs: [fixture("rename-a.json"), fixture("rename-b.json")] },
  { name: "demo", kind: "settings", path: ".gumply/demo-seeded.json", docs: [fixture("demo-a.json"), fixture("demo-b.json")] },
];

describe("merge properties on the fixture corpus", () => {
  for (const corpus of CORPORA) {
    it(`${corpus.name}: merge(B,B,X)=X and merge(B,X,B)=X byte for byte`, () => {
      for (const base of corpus.docs) {
        for (const other of corpus.docs) {
          const left = mergeByKind(corpus.kind, base, base, other, corpus.path);
          expect(left.ok).toBe(true);
          if (left.ok) expect(left.bytes).toEqual(other);
          const right = mergeByKind(corpus.kind, base, other, base, corpus.path);
          expect(right.ok).toBe(true);
          if (right.ok) expect(right.bytes).toEqual(other);
        }
      }
    });
  }

  it("page delegates to E3 and file/obsidian never merge", () => {
    const page = mergeByKind("page", B("# A\n"), B("# A\n"), B("# B\n"));
    expect(page.ok).toBe(true);
    if (page.ok) expect(text(page.bytes)).toBe("# B\n");
    expect(mergeByKind("file", B("a"), B("a"), B("b"))).toEqual({ ok: false });
    expect(mergeByKind("obsidian", B("a"), B("a"), B("b"))).toEqual({ ok: false });
  });

  it("fails closed on invalid UTF-8 and invalid JSON", () => {
    const invalid = new Uint8Array([0xff, 0xfe]);
    expect(mergeByKind("board", B("{}"), invalid, B("{\"nodes\":[],\"edges\":[]}"))).toEqual({ ok: false });
    expect(mergeByKind("base", B("a: 1\n"), B("a: 2\n"), invalid)).toEqual({ ok: false });
    expect(mergeByKind("settings", B("{}"), invalid, B("{\"types\":{}}"), ".gumply/types.json")).toEqual({ ok: false });
    expect(mergeByKind("ink", B("{\"version\":1,\"strokes\":[]}"), B("{bad"), B("{\"version\":2,\"strokes\":[]}"))).toEqual({ ok: false });
    expect(mergeByKind("settings", B("{}"), B("{bad"), B("{\"types\":{}}"), ".gumply/types.json")).toEqual({ ok: false });
  });
});

describe("board merge", () => {
  const base = "{\n\t\"nodes\": [\n\t\t{\"id\":\"n1\",\"type\":\"text\",\"text\":\"base\",\"x\":0,\"y\":0,\"width\":100,\"height\":100},\n\t\t{\"id\":\"n2\",\"type\":\"text\",\"text\":\"keep\",\"x\":10,\"y\":10,\"width\":100,\"height\":100}\n\t],\n\t\"edges\": [{\"id\":\"e1\",\"fromNode\":\"n1\",\"toNode\":\"n2\"}]\n}";

  it("merges changes and additions on different ids", () => {
    const local = base.replace('"text":"base"', '"text":"local"');
    const remote = base
      .replace('"text":"keep"', '"text":"remote"')
      .replace('"edges": [', '"edges": [\n\t\t{"id":"e2","fromNode":"n1","toNode":"n2"},');
    const result = mergeByKind("board", B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const board = parseCanvas(text(result.bytes));
    expect(board.nodes.find((node) => node.id === "n1")).toMatchObject({ text: "local" });
    expect(board.nodes.find((node) => node.id === "n2")).toMatchObject({ text: "remote" });
    expect(board.edges.map((edge) => edge.id)).toEqual(["e1", "e2"]);
  });

  it("merges a deletion on one id with an addition on another", () => {
    const local = "{\n\t\"nodes\": [\n\t\t{\"id\":\"n1\",\"type\":\"text\",\"text\":\"base\",\"x\":0,\"y\":0,\"width\":100,\"height\":100}\n\t],\n\t\"edges\": []\n}";
    const remote = base.replace('"nodes": [', '"nodes": [\n\t\t{"id":"n3","type":"text","text":"new","x":0,"y":0,"width":100,"height":100},');
    const result = mergeByKind("board", B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const board = parseCanvas(text(result.bytes));
    expect(board.nodes.map((node) => node.id)).toEqual(["n1", "n3"]);
    // A structural change takes the app's own save path (`serializeCanvas`).
    expect(text(result.bytes)).toBe(serializeCanvas(board));
  });

  it("fails when the same id changed on both sides", () => {
    const local = base.replace('"text":"base"', '"text":"local"');
    const remote = base.replace('"text":"base"', '"text":"remote"');
    expect(mergeByKind("board", B(base), B(local), B(remote))).toEqual({ ok: false });
  });

  it("fails when one side deleted a node the other changed", () => {
    const deleted = "{\n\t\"nodes\": [\n\t\t{\"id\":\"n2\",\"type\":\"text\",\"text\":\"keep\",\"x\":10,\"y\":10,\"width\":100,\"height\":100}\n\t],\n\t\"edges\": []\n}";
    const changed = base.replace('"text":"base"', '"text":"remote"');
    expect(mergeByKind("board", B(base), B(deleted), B(changed))).toEqual({ ok: false });
  });
});

describe("base merge", () => {
  const base = "# keep this comment\ngumply:\n  version: 1\nfilters:\n  and:\n    - file.inFolder(\"Projects\")\nviews:\n  - type: table\n    name: Table\n";

  it("merges different top-level nodes and keeps comments and unknown keys", () => {
    const local = base.replace("    name: Table", "    name: Local table");
    const remote = base
      .replace("  version: 1\n", "  version: 1\n  note: kept\n")
      .replace("filters:\n", "filters:  # remote filter note\n") + "formulas:\n  shout: 'x'\n";
    const result = mergeByKind("base", B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = text(result.bytes);
    expect(out).toContain('file.inFolder("Projects")');
    expect(out).toContain("name: Local table");
    expect(out).toContain("note: kept");
    expect(out).toContain("shout: 'x'");
    expect(out).toContain("# keep this comment");
    expect(out).toContain("# remote filter note");
  });

  it("keeps an unchanged node byte-identical (odd quoting, flow style, blank lines)", () => {
    const odd = "weird:  'single quoted'  \nflow: {b: 2,  a: 1}\n\n# between\nviews: []\n";
    const local = odd.replace("views: []", "views: [{type: table}]");
    const remote = odd + "formulas:\n  shout: 'x'\n";
    const result = mergeByKind("base", B(odd), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = text(result.bytes);
    expect(out).toContain("weird:  'single quoted'  \nflow: {b: 2,  a: 1}\n\n# between\n");
    expect(out).toContain("views: [{type: table}]");
    expect(out).toContain("shout: 'x'");
  });

  it("fails when the same top-level node changed on both sides", () => {
    const local = base.replace('file.inFolder("Projects")', 'file.inFolder("Archive")');
    const remote = base.replace('file.inFolder("Projects")', 'file.inFolder("Other")');
    expect(mergeByKind("base", B(base), B(local), B(remote))).toEqual({ ok: false });
  });
});

describe("ink merge", () => {
  const base = fixture("ink-a.json");

  it("merges a stroke change and an addition, taking the higher version", () => {
    const local = B(text(base).replace('"id": "s1", "width": 2', '"id": "s1", "width": 5'));
    const remote = fixture("ink-b.json");
    const result = mergeByKind("ink", base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = JSON.parse(text(result.bytes)) as { version: number; strokes: Array<{ id: string; width?: number }> };
    expect(out.version).toBe(2);
    expect(out.strokes.find((stroke) => stroke.id === "s1")?.width).toBe(5);
    expect(out.strokes.find((stroke) => stroke.id === "s3")).toBeTruthy();
  });

  it("keeps a stroke deleted on one side and changed on the other", () => {
    const withoutS2 = JSON.parse(text(base)) as { strokes: Array<{ id: string }> };
    withoutS2.strokes = withoutS2.strokes.filter((stroke) => stroke.id !== "s2");
    const local = B(JSON.stringify(withoutS2));
    const remote = B(text(base).replace('"id": "s2", "width": 3', '"id": "s2", "width": 9'));
    const result = mergeByKind("ink", base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = JSON.parse(text(result.bytes)) as { strokes: Array<{ id: string; width?: number }> };
    expect(out.strokes.find((stroke) => stroke.id === "s2")?.width).toBe(9);
  });

  it("keeps both versions when one stroke changed on both sides", () => {
    const local = B(text(base).replace('"id": "s1", "width": 2', '"id": "s1", "width": 5'));
    const remote = B(text(base).replace('"id": "s1", "width": 2', '"id": "s1", "width": 8'));
    const result = mergeByKind("ink", base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const strokes = JSON.parse(text(result.bytes)).strokes as Array<{ id: string; width: number }>;
    expect(strokes.find((stroke) => stroke.id === "s1")?.width).toBe(8);
    expect(strokes.find((stroke) => stroke.id === "s1-local")?.width).toBe(5);
  });
});

describe("settings merge", () => {
  const graph = fixture("graph-a.json");

  it("merges graph filters and groups independently", () => {
    const local = B(text(graph).replace('"search": ""', '"search": "local"'));
    const remote = B(text(graph).replace('#e05252', '#000000').replace('"showOrphans": true', '"showOrphans": false'));
    const result = mergeByKind("settings", graph, local, remote, ".gumply/graph.json");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = JSON.parse(text(result.bytes)) as {
      groups: Array<{ query: string; color: string }>;
      filters: { search: string; showOrphans: boolean };
    };
    expect(out.filters).toMatchObject({ search: "local", showOrphans: false });
    expect(out.groups[0]?.color).toBe("#000000");
  });

  it("fails when the same graph filter key changed on both sides", () => {
    const local = B(text(graph).replace('"search": ""', '"search": "local"'));
    const remote = B(text(graph).replace('"search": ""', '"search": "remote"'));
    expect(mergeByKind("settings", graph, local, remote, ".gumply/graph.json")).toEqual({ ok: false });
  });

  it("unions sync-dismissed ids", () => {
    const base = fixture("dismissed-a.json");
    const local = B(JSON.stringify({ notACopy: ["Page (copy).md", "Local (copy).md"] }, null, 2) + "\n");
    const remote = fixture("dismissed-b.json");
    const result = mergeByKind("settings", base, local, remote, ".gumply/sync-dismissed.json");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(text(result.bytes)).notACopy).toEqual(["Local (copy).md", "Other (copy).md", "Page (copy).md"]);
  });

  it("merges rename-pending entries by (oldId, instance) and fails one pair changed twice", () => {
    const base = fixture("rename-a.json");
    const baseDoc = JSON.parse(text(base)) as { version: number; renames: Array<Record<string, string>> };
    const extra = (oldId: string) => ({ oldId, newId: `${oldId}!`, oldTitle: oldId, newTitle: `${oldId}!`, instance: "device", startedAt: "2026-01-03T00:00:00.000Z" });
    const local = B(JSON.stringify({ ...baseDoc, renames: [...baseDoc.renames, extra("b")] }, null, 2) + "\n");
    const remote = B(JSON.stringify({ ...baseDoc, renames: [...baseDoc.renames, extra("c")] }, null, 2) + "\n");
    const clean = mergeByKind("settings", base, local, remote, ".gumply/rename-pending.json");
    expect(clean.ok).toBe(true);
    if (clean.ok) expect(JSON.parse(text(clean.bytes)).renames).toHaveLength(3);

    const changedLocal = B(text(base).replace('"oldTitle": "Old"', '"oldTitle": "L"'));
    const changedRemote = B(text(base).replace('"oldTitle": "Old"', '"oldTitle": "R"'));
    expect(mergeByKind("settings", base, changedLocal, changedRemote, ".gumply/rename-pending.json")).toEqual({ ok: false });
  });

  it("fails closed for an unknown settings file or a shape mismatch", () => {
    expect(mergeByKind("settings", graph, graph, graph, ".gumply/other.json")).toEqual({ ok: false });
    expect(mergeByKind("settings", graph, graph, graph)).toEqual({ ok: false });
    expect(mergeByKind("settings", fixture("graph-a.json"), fixture("graph-a.json"), fixture("graph-a.json"), ".gumply/types.json")).toEqual({ ok: false });
    expect(mergeByKind("settings", B("{}"), B("{}"), B("{}"), ".gumply/graph.json")).toEqual({ ok: false });
  });
});
