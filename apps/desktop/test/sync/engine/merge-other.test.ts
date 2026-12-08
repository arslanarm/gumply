import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCanvas, parsePageInk, serializeCanvas, serializePageInk } from "@gumply/core";
import { mergeByKind } from "../../../src/sync/engine/merge-by-kind.js";
import { mergeBoards } from "../../../src/sync/engine/merge-board.js";
import { mergeBaseText } from "../../../src/sync/engine/merge-base.js";
import { mergeInkText } from "../../../src/sync/engine/merge-ink.js";
import { mergeSettingsText } from "../../../src/sync/engine/merge-settings.js";
import type { FileKind } from "../../../src/sync/engine/types.js";

const enc = new TextEncoder();
const B = (text: string) => enc.encode(text);
const bytes = (relative: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(relative, import.meta.url))));
const text = (value: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(value);
const mergeKind = (kind: FileKind, base: Uint8Array, local: Uint8Array, remote: Uint8Array, path = "") =>
  mergeByKind(kind, path, base, local, remote);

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
          const left = mergeKind(corpus.kind, base, base, other, corpus.path);
          expect(left.ok).toBe(true);
          if (left.ok) expect(left.bytes).toEqual(other);
          const right = mergeKind(corpus.kind, base, other, base, corpus.path);
          expect(right.ok).toBe(true);
          if (right.ok) expect(right.bytes).toEqual(other);
        }
      }
    });
  }

  it("the inner text merges have the same two properties (shortcuts off)", () => {
    const t = (value: Uint8Array) => text(value);
    const appBoard = (value: string) => serializeCanvas(parseCanvas(value));
    const appInk = (value: string) => serializePageInk(parsePageInk(JSON.parse(value) as unknown));
    const appJson = (value: string) => JSON.stringify(JSON.parse(value), null, 2) + "\n";
    const appDismissed = (value: string) => {
      const data = JSON.parse(value) as { notACopy?: string[] };
      return JSON.stringify({ ...data, notACopy: [...new Set(data.notACopy ?? [])].sort() }, null, 2) + "\n";
    };
    const appDemo = (value: string) => JSON.stringify(JSON.parse(value), null, 2);

    const cases: Array<{ kind: FileKind; base: string; other: string; expected: (value: string) => string; run: (local: string, remote: string) => string | null }> = [
      {
        kind: "board",
        base: text(CANVAS[0]!),
        other: text(CANVAS[0]!).replace('"text":"# Goals', '"text":"# Inner Goals'),
        expected: appBoard,
        run: (local, remote) => mergeBoards(t(CANVAS[0]!), local, remote),
      },
      {
        kind: "base",
        base: "a: 1\nb: 2\n",
        other: "a: 2\nb: 2\n",
        expected: (value) => value,
        run: (local, remote) => mergeBaseText("a: 1\nb: 2\n", local, remote),
      },
      {
        kind: "ink",
        base: text(fixture("ink-a.json")),
        other: text(fixture("ink-b.json")),
        expected: appInk,
        run: (local, remote) => mergeInkText(t(fixture("ink-a.json")), local, remote),
      },
      {
        kind: "settings",
        base: text(fixture("graph-a.json")),
        other: text(fixture("graph-b.json")),
        expected: appJson,
        run: (local, remote) => mergeSettingsText(".gumply/graph.json", t(fixture("graph-a.json")), local, remote),
      },
      {
        kind: "settings",
        base: text(fixture("types-a.json")),
        other: text(fixture("types-b.json")),
        expected: appJson,
        run: (local, remote) => mergeSettingsText(".gumply/types.json", t(fixture("types-a.json")), local, remote),
      },
      {
        kind: "settings",
        base: '{\n  "notACopy": [\n    "Page (copy).md"\n  ]\n}\n',
        other: '{\n  "notACopy": [\n    "Page (copy).md",\n    "Other (copy).md"\n  ]\n}\n',
        expected: appDismissed,
        run: (local, remote) =>
          mergeSettingsText(".gumply/sync-dismissed.json", '{\n  "notACopy": [\n    "Page (copy).md"\n  ]\n}\n', local, remote),
      },
      {
        kind: "settings",
        base: text(fixture("rename-a.json")),
        other: text(fixture("rename-b.json")),
        expected: appJson,
        run: (local, remote) => mergeSettingsText(".gumply/rename-pending.json", t(fixture("rename-a.json")), local, remote),
      },
      {
        kind: "settings",
        base: text(fixture("demo-a.json")),
        other: text(fixture("demo-b.json")),
        expected: appDemo,
        run: (local, remote) => mergeSettingsText(".gumply/demo-seeded.json", t(fixture("demo-a.json")), local, remote),
      },
    ];
    for (const item of cases) {
      const expected = item.expected(item.other);
      const left = item.run(item.base, item.other);
      expect(left, `${item.kind} left`).toBe(expected);
      const right = item.run(item.other, item.base);
      expect(right, `${item.kind} right`).toBe(expected);
    }

    for (const base of BASE) {
      for (const other of BASE) {
        const expected = text(other);
        expect(mergeBaseText(text(base), text(base), text(other))).toBe(expected);
        expect(mergeBaseText(text(base), text(other), text(base))).toBe(expected);
      }
    }
    for (const base of CANVAS) {
      for (const other of CANVAS) {
        const expected = serializeCanvas(parseCanvas(text(other)));
        expect(mergeBoards(text(base), text(base), text(other))).toBe(expected);
        expect(mergeBoards(text(base), text(other), text(base))).toBe(expected);
      }
    }
  });

  it("page delegates to E3 and file/obsidian never merge", () => {
    const page = mergeKind("page", B("# A\n"), B("# A\n"), B("# B\n"));
    expect(page.ok).toBe(true);
    if (page.ok) expect(text(page.bytes)).toBe("# B\n");
    expect(mergeKind("file", B("a"), B("a"), B("b"))).toEqual({ ok: false });
    expect(mergeKind("obsidian", B("a"), B("a"), B("b"))).toEqual({ ok: false });
  });

  it("fails closed on invalid UTF-8 and invalid JSON", () => {
    const invalid = new Uint8Array([0xff, 0xfe]);
    expect(mergeKind("board", B("{}"), invalid, B("{\"nodes\":[],\"edges\":[]}"))).toEqual({ ok: false });
    expect(mergeKind("base", B("a: 1\n"), B("a: 2\n"), invalid)).toEqual({ ok: false });
    expect(mergeKind("settings", B("{}"), invalid, B("{\"types\":{}}"), ".gumply/types.json")).toEqual({ ok: false });
    expect(mergeKind("ink", B("{\"version\":1,\"strokes\":[]}"), B("{bad"), B("{\"version\":2,\"strokes\":[]}"))).toEqual({ ok: false });
    expect(mergeKind("settings", B("{}"), B("{bad"), B("{\"types\":{}}"), ".gumply/types.json")).toEqual({ ok: false });
  });
});

describe("board merge", () => {
  const base = "{\n\t\"nodes\": [\n\t\t{\"id\":\"n1\",\"type\":\"text\",\"text\":\"base\",\"x\":0,\"y\":0,\"width\":100,\"height\":100},\n\t\t{\"id\":\"n2\",\"type\":\"text\",\"text\":\"keep\",\"x\":10,\"y\":10,\"width\":100,\"height\":100}\n\t],\n\t\"edges\": [{\"id\":\"e1\",\"fromNode\":\"n1\",\"toNode\":\"n2\"}]\n}";

  it("merges changes and additions on different ids", () => {
    const local = base.replace('"text":"base"', '"text":"local"');
    const remote = base
      .replace('"text":"keep"', '"text":"remote"')
      .replace('"edges": [', '"edges": [\n\t\t{"id":"e2","fromNode":"n1","toNode":"n2"},');
    const result = mergeKind("board", B(base), B(local), B(remote));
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
    const result = mergeKind("board", B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const board = parseCanvas(text(result.bytes));
    expect(board.nodes.map((node) => node.id)).toEqual(["n1", "n3"]);
    // A structural change takes the app's own save path (`serializeCanvas`).
    expect(text(result.bytes)).toBe(serializeCanvas(board));
  });

  it("takes the z-order from the one side that reordered while the other edited", () => {
    const node = (id: string, text: string) => `{"id":"${id}","type":"text","text":"${text}","x":0,"y":0,"width":100,"height":100}`;
    const local = `{\n\t"nodes": [\n\t\t${node("n2", "keep")},\n\t\t${node("n1", "base")}\n\t],\n\t"edges": []\n}`;
    const remote = base.replace('"text":"base"', '"text":"remote"');
    const result = mergeKind("board", B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(parseCanvas(text(result.bytes)).nodes.map((item) => item.id)).toEqual(["n2", "n1"]);
    expect(parseCanvas(text(result.bytes)).nodes[1]).toMatchObject({ text: "remote" });
  });

  it("fails when a merged edge points at a node deleted on the other side", () => {
    const local = "{\n\t\"nodes\": [\n\t\t{\"id\":\"n1\",\"type\":\"text\",\"text\":\"base\",\"x\":0,\"y\":0,\"width\":100,\"height\":100}\n\t],\n\t\"edges\": []\n}";
    const remote = base.replace('"edges": [', '"edges": [\n\t\t{"id":"e2","fromNode":"n1","toNode":"n2"},');
    expect(mergeKind("board", B(base), B(local), B(remote))).toEqual({ ok: false });
  });

  it("fails when the same id changed on both sides", () => {
    const local = base.replace('"text":"base"', '"text":"local"');
    const remote = base.replace('"text":"base"', '"text":"remote"');
    expect(mergeKind("board", B(base), B(local), B(remote))).toEqual({ ok: false });
  });

  it("fails when one side deleted a node the other changed", () => {
    const deleted = "{\n\t\"nodes\": [\n\t\t{\"id\":\"n2\",\"type\":\"text\",\"text\":\"keep\",\"x\":10,\"y\":10,\"width\":100,\"height\":100}\n\t],\n\t\"edges\": []\n}";
    const changed = base.replace('"text":"base"', '"text":"remote"');
    expect(mergeKind("board", B(base), B(deleted), B(changed))).toEqual({ ok: false });
  });
});

describe("base merge", () => {
  const base = "# keep this comment\ngumply:\n  version: 1\nfilters:\n  and:\n    - file.inFolder(\"Projects\")\nviews:\n  - type: table\n    name: Table\n";

  it("merges different top-level nodes and keeps comments and unknown keys", () => {
    const local = base.replace("    name: Table", "    name: Local table");
    const remote = base
      .replace("  version: 1\n", "  version: 1\n  note: kept\n")
      .replace("filters:\n", "filters:  # remote filter note\n") + "formulas:\n  shout: 'x'\n";
    const result = mergeKind("base", B(base), B(local), B(remote));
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
    const result = mergeKind("base", B(odd), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = text(result.bytes);
    expect(out).toContain("weird:  'single quoted'  \nflow: {b: 2,  a: 1}\n\n# between\n");
    expect(out).toContain("views: [{type: table}]");
    expect(out).toContain("shout: 'x'");
  });

  it("keeps a comment added above a later key while the other side edits another key", () => {
    const base = "a: 1\nb: 2\nc: 3\n";
    const local = "a: 1\n# note b\nb: 2\nc: 3\n";
    const remote = "a: 1\nb: 2\nc: 30\n";
    const result = mergeKind("base", B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(text(result.bytes)).toContain("# note b");
    expect(text(result.bytes)).toContain("c: 30");
  });

  it("keeps a header comment edited on one side while the other edits a key", () => {
    const base = "# old header\na: 1\nb: 2\n";
    const local = "# new header\na: 1\nb: 2\n";
    const remote = "# old header\na: 1\nb: 20\n";
    const result = mergeKind("base", B(base), B(local), B(remote));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(text(result.bytes)).toContain("# new header");
    expect(text(result.bytes)).toContain("b: 20");
  });

  it("fails when the same top-level node changed on both sides", () => {
    const local = base.replace('file.inFolder("Projects")', 'file.inFolder("Archive")');
    const remote = base.replace('file.inFolder("Projects")', 'file.inFolder("Other")');
    expect(mergeKind("base", B(base), B(local), B(remote))).toEqual({ ok: false });
  });
});

describe("ink merge", () => {
  const base = fixture("ink-a.json");

  it("merges a stroke change and an addition", () => {
    const local = B(text(base).replace('"id": "s1", "width": 2', '"id": "s1", "width": 5'));
    const remote = fixture("ink-b.json");
    const result = mergeKind("ink", base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = JSON.parse(text(result.bytes)) as { version: number; strokes: Array<{ id: string; width?: number }> };
    expect(out.version).toBe(1);
    expect(out.strokes.find((stroke) => stroke.id === "s1")?.width).toBe(5);
    expect(out.strokes.find((stroke) => stroke.id === "s3")).toBeTruthy();
  });

  it("keeps L's copy right after R's stroke when the strokes were reordered", () => {
    const doc = JSON.parse(text(base)) as { version: number; strokes: Array<{ id: string; width: number }> };
    doc.strokes.push({ id: "s3", width: 1, points: [[5, 5]] } as never);
    const b = B(JSON.stringify(doc));
    const localDoc = JSON.parse(text(b)) as { strokes: Array<{ id: string; width: number }> };
    localDoc.strokes = [localDoc.strokes[2]!, { ...localDoc.strokes[0]!, width: 5 }, localDoc.strokes[1]!];
    const local = B(JSON.stringify(localDoc));
    const remoteDoc = JSON.parse(text(b)) as { strokes: Array<{ id: string; width: number }> };
    remoteDoc.strokes[0]!.width = 8;
    const remote = B(JSON.stringify(remoteDoc));
    const result = mergeKind("ink", b, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ids = (JSON.parse(text(result.bytes)) as { strokes: Array<{ id: string }> }).strokes.map((stroke) => stroke.id);
    const at = ids.findIndex((id) => id.startsWith("s1~"));
    expect(at).toBeGreaterThan(0);
    expect(ids[at - 1]).toBe("s1");
  });

  it("fails closed on a duplicate stroke id", () => {
    const duplicate = B(text(base).replace('{ "id": "s2"', '{ "id": "s1"'));
    expect(mergeKind("ink", base, base, duplicate)).toEqual({ ok: false });
  });

  it("a second merge with the first result adds no copy", () => {
    const local = B(text(base).replace('"id": "s1", "width": 2', '"id": "s1", "width": 5'));
    const remote = B(text(base).replace('"id": "s1", "width": 2', '"id": "s1", "width": 8'));
    const first = mergeKind("ink", base, local, remote);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = mergeKind("ink", base, local, first.bytes);
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.bytes).toEqual(first.bytes);
  });

  it("fails closed on ink newer than this app writes", () => {
    const newer = B(text(base).replace('"version": 1', '"version": 2'));
    expect(mergeKind("ink", base, base, newer)).toEqual({ ok: false });
  });

  it("keeps a stroke deleted on one side and changed on the other", () => {
    const withoutS2 = JSON.parse(text(base)) as { strokes: Array<{ id: string }> };
    withoutS2.strokes = withoutS2.strokes.filter((stroke) => stroke.id !== "s2");
    const local = B(JSON.stringify(withoutS2));
    const remote = B(text(base).replace('"id": "s2", "width": 3', '"id": "s2", "width": 9'));
    const result = mergeKind("ink", base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = JSON.parse(text(result.bytes)) as { strokes: Array<{ id: string; width?: number }> };
    expect(out.strokes.find((stroke) => stroke.id === "s2")?.width).toBe(9);
  });

  it("keeps both versions when one stroke changed on both sides", () => {
    const local = B(text(base).replace('"id": "s1", "width": 2', '"id": "s1", "width": 5'));
    const remote = B(text(base).replace('"id": "s1", "width": 2', '"id": "s1", "width": 8'));
    const result = mergeKind("ink", base, local, remote);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const strokes = JSON.parse(text(result.bytes)).strokes as Array<{ id: string; width: number }>;
    expect(strokes.find((stroke) => stroke.id === "s1")?.width).toBe(8);
    const kept = strokes.find((stroke) => /^s1~[0-9a-f]{8}$/.test(stroke.id));
    expect(kept?.width).toBe(5);
    const again = mergeKind("ink", base, local, remote);
    expect(again.ok && text(again.bytes)).toBe(text(result.bytes));
  });
});

describe("settings merge", () => {
  const graph = fixture("graph-a.json");

  it("merges graph filters and groups independently", () => {
    const local = B(text(graph).replace('"search": ""', '"search": "local"'));
    const remote = B(text(graph).replace('#e05252', '#000000').replace('"showOrphans": true', '"showOrphans": false'));
    const result = mergeKind("settings", graph, local, remote, ".gumply/graph.json");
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
    expect(mergeKind("settings", graph, local, remote, ".gumply/graph.json")).toEqual({ ok: false });
  });

  it("unions sync-dismissed ids", () => {
    const base = fixture("dismissed-a.json");
    const local = B(JSON.stringify({ notACopy: ["Page (copy).md", "Local (copy).md"] }, null, 2) + "\n");
    const remote = fixture("dismissed-b.json");
    const result = mergeKind("settings", base, local, remote, ".gumply/sync-dismissed.json");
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
    const clean = mergeKind("settings", base, local, remote, ".gumply/rename-pending.json");
    expect(clean.ok).toBe(true);
    if (clean.ok) expect(JSON.parse(text(clean.bytes)).renames).toHaveLength(3);

    const changedLocal = B(text(base).replace('"oldTitle": "Old"', '"oldTitle": "L"'));
    const changedRemote = B(text(base).replace('"oldTitle": "Old"', '"oldTitle": "R"'));
    expect(mergeKind("settings", base, changedLocal, changedRemote, ".gumply/rename-pending.json")).toEqual({ ok: false });
  });

  it("takes graph group order from the one side that reordered", () => {
    const groups = [
      { query: "tag:#home", color: "#52a052" },
      { query: "path:Projects", color: "#5252e0" },
    ];
    const base = B(JSON.stringify({ groups, filters: { search: "" } }, null, 2) + "\n");
    const local = B(JSON.stringify({ groups: [...groups].reverse(), filters: { search: "" } }, null, 2) + "\n");
    const remote = B(JSON.stringify({ groups, filters: { search: "remote" } }, null, 2) + "\n");
    const result = mergeKind("settings", base, local, remote, ".gumply/graph.json");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = JSON.parse(text(result.bytes)) as { groups: Array<{ query: string }>; filters: { search: string } };
    expect(out.groups.map((group) => group.query)).toEqual(["path:Projects", "tag:#home"]);
    expect(out.filters.search).toBe("remote");
  });

  it("fails closed on an id-keyed settings list with a missing or duplicate id", () => {
    const rename = fixture("rename-a.json");
    const missing = B(text(rename).replace('"instance": "device-a"', '"instanceX": "device-a"'));
    expect(mergeKind("settings", rename, rename, missing, ".gumply/rename-pending.json")).toEqual({ ok: false });
    const duplicate = B(text(rename).replace('"oldId": "a"', '"oldId": "a"').replace('"instance": "device-a"', '"instance": "device-a"').replace('"renames": [', '"renames": [\n    {"oldId":"a","newId":"b","oldTitle":"O","newTitle":"N","instance":"device-a","startedAt":"x"},'));
    expect(mergeKind("settings", rename, rename, duplicate, ".gumply/rename-pending.json")).toEqual({ ok: false });
  });

  it("fails closed for an unknown settings file or a shape mismatch", () => {
    expect(mergeKind("settings", graph, graph, graph, ".gumply/other.json")).toEqual({ ok: false });
    expect(mergeKind("settings", graph, graph, graph)).toEqual({ ok: false });
    expect(mergeKind("settings", fixture("graph-a.json"), fixture("graph-a.json"), fixture("graph-a.json"), ".gumply/types.json")).toEqual({ ok: false });
    expect(mergeKind("settings", B("{}"), B("{}"), B("{}"), ".gumply/graph.json")).toEqual({ ok: false });
  });
});
