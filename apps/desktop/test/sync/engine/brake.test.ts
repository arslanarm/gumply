import { describe, expect, it } from "vitest";
import {
  assessRound,
  continueRound,
  resume,
  pendingState,
  stopRound,
  trips,
  type BrakeRound,
  type IncomingCommit,
  type OutgoingChange,
} from "../../../src/sync/engine/brake.js";
import type { Change, IntentKind } from "../../../src/sync/engine/types.js";

const put = (fileId: string, path = `${fileId}.md`, base: string | null = "old"): Change => ({
  op: "put",
  fileId,
  path,
  kind: "page",
  hash: `h${fileId}`,
  size: 1,
  blobId: `b${fileId}`,
  epoch: 1,
  base,
});
const move = (fileId: string, path: string): Change => ({ op: "move", fileId, path });
const remove = (fileId: string): Change => ({ op: "remove", fileId });
const commit = (changes: Change[], intent: IntentKind = "edit", deviceName = "Laptop"): IncomingCommit => ({
  intent,
  author: { deviceName },
  changes,
});
const round = (overrides: Partial<BrakeRound> = {}): BrakeRound => ({
  intent: "edit",
  commits: [],
  localFileIds: [],
  outgoing: [],
  syncedFiles: 100,
  ...overrides,
});
const writes = (count: number, byGumply = false): OutgoingChange[] =>
  Array.from({ length: count }, (_, index) => ({
    fileId: `p${index}`,
    path: `p${index}.md`,
    action: "replace",
    byGumply,
  }));
const deletes = (count: number): OutgoingChange[] =>
  Array.from({ length: count }, (_, index) => ({ fileId: `d${index}`, path: `.trash/t/d${index}.md`, action: "delete", byGumply: false }));

describe("mass-change brake (§8)", () => {
  it("60 remote deletes trip it", () => {
    const commits = Array.from({ length: 60 }, (_, index) => commit([move(`d${index}`, `.trash/t/d${index}.md`)]));
    const result = assessRound(round({ commits, localFileIds: Array.from({ length: 100 }, (_, i) => `d${i}`) }));
    expect(result.count).toBe(60);
    expect(result.trips).toBe(true);
    expect(result.items[0]).toMatchObject({ action: "delete", device: "Laptop" });
  });

  it("Stop applies nothing; Continue applies exactly the pending round", () => {
    const original = round({ outgoing: deletes(60), syncedFiles: 100 });
    const assessment = assessRound(original);
    const pending = pendingState(original, assessment);
    expect(pending.status).toBe("pending");
    const paused = stopRound();
    expect(paused).toEqual({ status: "paused" });
    expect(continueRound(paused).round).toBeUndefined();
    expect(resume()).toEqual({ status: "running" });
    const resumed = continueRound(pending);
    expect(resumed.round).toBe(original);
    expect(resumed.state.status).toBe("running");
    // The pending round is plain JSON for state.json (§9) and survives a round trip.
    const stored = JSON.parse(JSON.stringify(pending)) as typeof pending;
    expect(continueRound(stored).round).toEqual(original);
  });

  it("a rename with 300 link rewrites is one item and does not trip", () => {
    const changes = Array.from({ length: 300 }, (_, index) => put(`p${index}`, `New ${index}.md`));
    const result = assessRound(round({ intent: "rename", commits: [commit(changes, "rename")], syncedFiles: 100 }));
    expect(result.count).toBe(1);
    expect(result.trips).toBe(false);
    expect(result.items).toHaveLength(1);
  });

  it("a local rename round does not hide incoming deletes", () => {
    const commits = Array.from({ length: 60 }, (_, index) => commit([move(`d${index}`, `.trash/t/d${index}.md`)]));
    const localRename: OutgoingChange[] = [{ fileId: "renamed", path: "New name.md", action: "move", byGumply: true }];
    const result = assessRound(round({ intent: "rename", commits, outgoing: localRename, syncedFiles: 100 }));
    expect(result.count).toBe(61);
    expect(result.trips).toBe(true);
    expect(result.items.some((item) => item.action === "delete")).toBe(true);
  });

  it("a rename commit cannot hide 60 Trash moves", () => {
    const changes = Array.from({ length: 60 }, (_, index) => move(`d${index}`, `.trash/t/d${index}.md`));
    const result = assessRound(round({ commits: [commit(changes, "rename")], syncedFiles: 100 }));
    expect(result.count).toBe(60);
    expect(result.trips).toBe(true);
  });

  it("Gumply moving a folder of 60 pages it never wrote does not trip", () => {
    const moves: OutgoingChange[] = Array.from({ length: 60 }, (_, index) => ({
      fileId: `m${index}`,
      path: `New/${index}.md`,
      action: "move",
      byGumply: true,
    }));
    expect(assessRound(round({ outgoing: moves, syncedFiles: 60 })).trips).toBe(false);
    expect(assessRound(round({ outgoing: moves.map((move) => ({ ...move, byGumply: false })), syncedFiles: 60 })).trips).toBe(true);
  });

  it("an emptied local folder's deletes trip it", () => {
    const result = assessRound(round({ outgoing: deletes(60), syncedFiles: 100 }));
    expect(result.count).toBe(60);
    expect(result.trips).toBe(true);
  });

  it("9 changes in a 12-file vault do not trip", () => {
    expect(trips(9, 12)).toBe(false);
    expect(assessRound(round({ outgoing: writes(9), syncedFiles: 12 })).trips).toBe(false);
  });

  it("11 changes in a 40-file vault trip it (>20%)", () => {
    expect(trips(11, 40)).toBe(true);
    expect(assessRound(round({ outgoing: writes(11), syncedFiles: 40 })).trips).toBe(true);
  });

  it("Gumply's own edits of 100 pages do not trip", () => {
    const result = assessRound(round({ outgoing: writes(100, true), syncedFiles: 12 }));
    expect(result.count).toBe(0);
    expect(result.trips).toBe(false);
  });

  it("an outside tool's 100 replaces do trip", () => {
    expect(assessRound(round({ outgoing: writes(100, false), syncedFiles: 1000 })).trips).toBe(true);
  });

  it("initial and rotate are exempt; the tripped round is still listed", () => {
    for (const intent of ["initial", "rotate"] as const) {
      const result = assessRound(round({ intent, outgoing: writes(100), syncedFiles: 100 }));
      expect(result.exempt).toBe(true);
      expect(result.trips).toBe(false);
      expect(result.count).toBe(100);
    }
  });

  it("exempts each side on its own: initial and rotate commits don't hide other commits or local changes", () => {
    const ids = Array.from({ length: 60 }, (_, index) => `p${index}`);
    for (const intent of ["initial", "rotate"] as const) {
      const exempt = commit(ids.map((id) => put(id)), intent);
      expect(assessRound(round({ commits: [exempt], localFileIds: ids })).trips).toBe(false);
      expect(assessRound(round({ commits: [exempt, commit([put("p0")])], localFileIds: ids }))).toMatchObject({ count: 1, trips: false });
      expect(assessRound(round({ commits: [exempt], localFileIds: ids, outgoing: deletes(60) }))).toMatchObject({ count: 60, trips: true });
      expect(assessRound(round({ intent, commits: [commit(ids.map((id) => put(id)))], localFileIds: ids })).trips).toBe(true);
    }
  });

  it.each(["initial", "rotate"] as const)("deletes, moves and removes inside an incoming %s commit always count; its puts don't", (intent) => {
    const ids = Array.from({ length: 60 }, (_, index) => `p${index}`);
    const of = (changes: Change[]) => assessRound(round({ commits: [commit(changes, intent)], localFileIds: ids }));
    expect(of([put("p0"), ...ids.map((id) => move(id, `.trash/t/${id}.md`))])).toMatchObject({ count: 60, trips: true });
    expect(of(ids.map((id) => move(id, `Moved/${id}.md`)))).toMatchObject({ count: 60, trips: true });
    expect(of(ids.map((id) => remove(id)))).toMatchObject({ count: 60, trips: true });
    expect(of(ids.map((id) => put(id)))).toMatchObject({ count: 0, trips: false });
  });

  it("counts incoming put/replace, move, delete into Trash and remove; a new file is not a replace", () => {
    const changes: Change[] = [
      put("existing"),
      put("new", "New.md", null),
      move("moved", "Other.md"),
      move("deleted", ".trash/t/deleted.md"),
      remove("gone"),
    ];
    const result = assessRound(round({ commits: [commit(changes)], localFileIds: ["existing", "moved", "deleted", "gone"], pathOf: (id) => (id === "gone" ? "Was here.md" : undefined) }));
    expect(result.items).toEqual([
      { fileId: "existing", path: "existing.md", action: "replace", device: "Laptop" },
      { fileId: "moved", path: "Other.md", action: "move", device: "Laptop" },
      { fileId: "deleted", path: ".trash/t/deleted.md", action: "delete", device: "Laptop" },
      { fileId: "gone", path: "Was here.md", action: "remove", device: "Laptop" },
    ]);
    expect(result.count).toBe(4);
  });

  it("outside moves count like outside replaces; Gumply's own moves do not", () => {
    const outgoing: OutgoingChange[] = [
      { fileId: "outside", path: "moved.md", action: "move", byGumply: false },
      { fileId: "ours", path: "ours.md", action: "move", byGumply: true },
      { fileId: "d", path: ".trash/t/d.md", action: "delete", byGumply: true },
      { fileId: "r", path: "", action: "remove", byGumply: true },
    ];
    const result = assessRound(round({ outgoing, syncedFiles: 100 }));
    expect(result.items.map((item) => item.action)).toEqual(["move", "delete", "remove"]);
    expect(result.items.every((item) => item.device === "local")).toBe(true);
  });
});
