import { afterEach, describe, expect, it } from "vitest";
import { parsePins, serializePins } from "../src/graph/graph-pins.js";
import {
  applyMovesFeed,
  applyPinsChange,
  baselineAfterPin,
  carriedPinLive,
  createMovesPoller,
  handlePinsMessage,
  movePinIds,
  movesQuery,
  nextCursor,
  onPinsCarried,
  pendingMoves,
  remainingCarried,
  pruneMissingPins,
  type MovesFeedResponse,
} from "../src/lib/graph-pins-store.js";

// #9ig2rdw5: pinned pages' stored form. Synthetic ids only.
describe("graph pins: stored form", () => {
  it("round-trips, rounded to a tenth of a unit", () => {
    const pins = new Map([
      ["Garden/Basil", [12.345, -40.06] as const],
      ["Notes/Plan", [0, 7] as const],
    ]);
    const back = parsePins(serializePins(pins));
    expect([...back]).toEqual([
      ["Garden/Basil", [12.3, -40.1]],
      ["Notes/Plan", [0, 7]],
    ]);
    expect(JSON.parse(serializePins(pins)).version).toBe(1);
  });

  it("ignores a missing, corrupt or odd file and skips bad entries, never throws", () => {
    expect(parsePins(null).size).toBe(0);
    expect(parsePins("{not json").size).toBe(0);
    expect(parsePins("[]").size).toBe(0);
    expect(parsePins(JSON.stringify({ version: 1, pins: "nope" })).size).toBe(0);
    const mixed = parsePins(
      JSON.stringify({ version: 1, pins: { ok: [1, 2], short: [1], text: ["1", 2], inf: [1, null], three: [1, 2, 3] } }),
    );
    expect([...mixed.keys()]).toEqual(["ok"]);
  });
});

describe("graph pins: a rename or move carries them (@lead, @opus-editor)", () => {
  const pins = () =>
    new Map<string, readonly [number, number]>([
      ["Garden", [0, 0]],
      ["Garden/Basil", [10, 20]],
      ["Garden/Basil/Notes", [11, 21]],
      ["Gardening", [5, 5]],
      ["Kitchen/Soup", [1, 2]],
    ]);

  it("a renamed page keeps its pin under its new id", () => {
    const moved = pins();
    expect(movePinIds(moved, "Kitchen/Soup", "Kitchen/Broth")).toBe(true);
    expect(moved.get("Kitchen/Broth")).toEqual([1, 2]);
    expect(moved.has("Kitchen/Soup")).toBe(false);
  });

  it("a moved folder page takes its sub-pages' pins along; a name that only starts the same is left alone", () => {
    const moved = pins();
    expect(movePinIds(moved, "Garden", "Outdoors/Garden")).toBe(true);
    expect([...moved.keys()].sort()).toEqual(["Gardening", "Kitchen/Soup", "Outdoors/Garden", "Outdoors/Garden/Basil", "Outdoors/Garden/Basil/Notes"]);
    expect(moved.get("Outdoors/Garden/Basil")).toEqual([10, 20]);
  });

  it("nothing pinned there, or the same id: nothing changes", () => {
    const same = pins();
    expect(movePinIds(same, "Reading", "Books")).toBe(false);
    expect(movePinIds(same, "Garden", "Garden")).toBe(false);
    expect(same).toEqual(pins());
  });
});

// #g2zntfs8: a pin whose page is gone (deleted, renamed outside Gumply) is
// orphaned; it must be dropped quietly, not counted in "N pages pinned".
describe("graph pins: only live pages count", () => {
  it("drops pins whose page no longer exists, keeping the live ones", () => {
    const pins = new Map<string, readonly [number, number]>([
      ["Gamma", [1, 1]],
      ["PinNotes", [2, 2]],
      ["Kept", [3, 3]],
    ]);
    const removed = pruneMissingPins(pins, (id) => id === "Kept");
    expect(removed).toBe(2);
    expect([...pins.keys()]).toEqual(["Kept"]);
  });

  it("keeps tag and attachment nodes, which aren't vault pages", () => {
    const tag = "\u0001tag:garden";
    const file = "\u0001file:attachments/photo.png";
    const pins = new Map<string, readonly [number, number]>([
      [tag, [1, 1]],
      [file, [2, 2]],
      ["Gone", [3, 3]],
    ]);
    expect(pruneMissingPins(pins, () => false)).toBe(1);
    expect([...pins.keys()]).toEqual([tag, file]);
  });

  it("keeps a pinned ghost while its unresolved link is still there (#g2zntfs8 review)", () => {
    const ghost = "ghost:future note";
    const pins = new Map<string, readonly [number, number]>([
      [ghost, [1, 2]],
      ["Gone", [3, 4]],
    ]);
    expect(pruneMissingPins(pins, (id) => id === ghost)).toBe(1);
    expect([...pins.keys()]).toEqual([ghost]);
  });

  it("is quiet when everything still exists", () => {
    const pins = new Map([["Here", [0, 0] as const]]);
    expect(pruneMissingPins(pins, () => true)).toBe(0);
    expect(pins.size).toBe(1);
  });
});

// #h6pzsd34: renames and moves the app did not make itself, from `GET /api/moves`.
describe("graph pins: the server's moves feed", () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  const at = "2026-12-10T00:00:00.000Z";
  const response = (over: Partial<MovesFeedResponse> = {}): MovesFeedResponse => ({
    epoch: "e1",
    seq: 3,
    reset: false,
    moves: [
      { seq: 1, from: "A", id: "B", at },
      { seq: 3, from: "B", id: "C", at },
    ],
    ...over,
  });

  const fakeStorage = (): Map<string, string> => {
    const store = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    };
    return store;
  };

  it("resumes after the last seq of the same epoch, and a reset applies nothing", () => {
    expect(pendingMoves(response(), null).map((move) => move.seq)).toEqual([1, 3]);
    expect(pendingMoves(response(), { epoch: "e1", lastSeq: 1 }).map((move) => move.seq)).toEqual([3]);
    // Another epoch, an absent cursor or a dropped tail: the server marks it reset.
    expect(pendingMoves(response({ reset: true }), { epoch: "old", lastSeq: 9 })).toEqual([]);
    expect(nextCursor(response())).toEqual({ epoch: "e1", lastSeq: 3 });
  });

  it("re-baselines when pins come back, so a move made with none pinned is never replayed", () => {
    const cursor = { epoch: "e1", lastSeq: 1 };
    expect(movesQuery(cursor, false)).toEqual({ since: 1, epoch: "e1" });
    // Nothing pinned -> pin again: ask without a cursor, so the server resets at the current seq.
    expect(baselineAfterPin(0, 1)).toBe(true);
    expect(movesQuery(cursor, baselineAfterPin(0, 1))).toEqual({});
    // A stale cursor would otherwise carry `Untitled` -> `Foo` onto a newly pinned `Untitled`.
    expect(pendingMoves(response({ moves: [{ seq: 2, from: "Untitled", id: "Foo", at }] }), cursor)).toHaveLength(1);
    // Other transitions keep the cursor (and a first load resumes it).
    expect(baselineAfterPin(1, 2)).toBe(false);
    expect(baselineAfterPin(0, 0)).toBe(false);
    expect(movesQuery(null, false)).toEqual({});
  });

  it("keeps a new pin off a reused id when a rename happened with no pins", () => {
    const store = fakeStorage();
    // A cursor saved before; then everything was unpinned, so polling stopped at seq 5.
    store.set("gumply:graph-moves:/vault", JSON.stringify({ epoch: "e1", lastSeq: 5 }));
    const seen: Array<[string, string]> = [];
    const stop = onPinsCarried((from, to) => seen.push([from, to]));
    try {
      // The stale feed would have carried "Untitled" -> "Foo" onto the new pin.
      const gap = response({ seq: 6, moves: [{ seq: 6, from: "Untitled", id: "Foo", at }] });
      expect(pendingMoves(gap, { epoch: "e1", lastSeq: 5 })).toHaveLength(1);

      // Pins came back (0 → 1): the poll asks without a cursor and the server resets at seq 6.
      expect(baselineAfterPin(0, 1)).toBe(true);
      expect(movesQuery({ epoch: "e1", lastSeq: 5 }, true)).toEqual({});
      expect(applyMovesFeed(response({ reset: true, seq: 6, moves: [] }), "/vault")).toBe(0);
      // The next normal poll since seq 6 carries nothing from the gap.
      expect(applyMovesFeed(gap, "/vault")).toBe(0);
      expect(seen).toEqual([]);
      expect(JSON.parse(store.get("gumply:graph-moves:/vault") ?? "null")).toEqual({ epoch: "e1", lastSeq: 6 });
    } finally {
      stop();
    }
  });

  it("carries a chain in order, once (a repeat, or a pin already gone, does nothing)", () => {
    fakeStorage();
    const seen: Array<[string, string]> = [];
    const stop = onPinsCarried((from, to) => seen.push([from, to]));
    try {
      const feed = response();
      expect(applyMovesFeed(feed, "/vault")).toBe(2);
      expect(seen).toEqual([
        ["A", "B"],
        ["B", "C"],
      ]);
      // The same snapshot again is a no-op: the cursor remembers every seq.
      expect(applyMovesFeed(feed, "/vault")).toBe(0);
      expect(seen).toHaveLength(2);

      // Idempotent carry: no pin on `from` means nothing changes.
      const pins = new Map<string, readonly [number, number]>([["X", [0, 0]]]);
      expect(movePinIds(pins, "A", "B")).toBe(false);
      expect([...pins.keys()]).toEqual(["X"]);
    } finally {
      stop();
    }
  });

  it("advances its cursor on a reset without carrying a (possibly wrong) move", () => {
    const store = fakeStorage();
    const seen: Array<[string, string]> = [];
    const stop = onPinsCarried((from, to) => seen.push([from, to]));
    try {
      expect(applyMovesFeed(response({ reset: true }), "/vault")).toBe(0);
      expect(seen).toEqual([]);
      // The pins are kept; the graph drops a pin only when its page no longer exists.
      expect(JSON.parse(store.get("gumply:graph-moves:/vault") ?? "null")).toEqual({ epoch: "e1", lastSeq: 3 });
    } finally {
      stop();
    }
  });

  it("runs a poll requested during a request after it, and only then reports idle for the held prune", async () => {
    fakeStorage();
    const queries: Array<{ since?: number; epoch?: string }> = [];
    const pending: Array<(feed: MovesFeedResponse) => void> = [];
    let idle = 0;
    const poller = createMovesPoller({
      vault: () => "/vault",
      fetch: (query) => {
        queries.push(query);
        return new Promise<MovesFeedResponse>((resolve) => pending.push(resolve));
      },
      apply: () => undefined,
      onIdle: () => {
        idle += 1;
      },
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    poller.poll();
    poller.poll(); // page-list update while a moves request is in flight
    expect(queries).toHaveLength(1);
    pending.shift()!(response({ reset: true, seq: 6 }));
    await settle();
    // The queued poll ran, so the prune must still wait for its carry.
    expect(queries).toHaveLength(2);
    expect(poller.busy()).toBe(true);
    expect(idle).toBe(0);
    pending.shift()!(response({ seq: 6 }));
    await settle();
    expect(poller.busy()).toBe(false);
    expect(idle).toBe(1);
  });

  it("reports busy while a moves request is in flight and settles it once (#kb4dwzxq/#h6pzsd34 e2e)", async () => {
    fakeStorage();
    const pending: Array<(feed: MovesFeedResponse) => void> = [];
    let idle = 0;
    const poller = createMovesPoller({
      vault: () => "/vault",
      fetch: () => new Promise<MovesFeedResponse>((resolve) => pending.push(resolve)),
      apply: () => undefined,
      onIdle: () => {
        idle += 1;
      },
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    poller.poll();
    expect(poller.busy()).toBe(true);
    pending.shift()!(response());
    await settle();
    expect(poller.busy()).toBe(false);
    expect(idle).toBe(1);
  });

  it("takes the baseline at once when pins return, so a rename right after the pin still carries", async () => {
    const store = fakeStorage();
    store.set("gumply:graph-moves:/vault", JSON.stringify({ epoch: "e1", lastSeq: 5 }));
    const queries: Array<{ since?: number; epoch?: string }> = [];
    const pending: Array<(feed: MovesFeedResponse) => void> = [];
    const seen: Array<[string, string]> = [];
    const stop = onPinsCarried((from, to) => seen.push([from, to]));
    const poller = createMovesPoller({
      vault: () => "/vault",
      fetch: (query) => {
        queries.push(query);
        return new Promise<MovesFeedResponse>((resolve) => pending.push(resolve));
      },
      apply: (feed, vault) => applyMovesFeed(feed, vault),
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      // The view had no pins, then a pin appeared (0 → 1): the request goes out now, without a cursor.
      poller.pins(0);
      poller.pins(1);
      expect(queries).toEqual([{}]);
      expect(store.has("gumply:graph-moves:/vault")).toBe(false);
      pending.shift()!(response({ reset: true, seq: 6, moves: [] }));
      await settle();

      // A rename that lands after the pin is newer than the baseline, so the poll carries it.
      poller.poll();
      expect(queries.at(-1)).toEqual({ since: 6, epoch: "e1" });
      pending.shift()!(response({ seq: 7, moves: [{ seq: 7, from: "Untitled", id: "Foo", at }] }));
      await settle();
      expect(seen).toEqual([["Untitled", "Foo"]]);
    } finally {
      stop();
    }
  });

  it("queues a baseline requested while a poll is in flight", async () => {
    const store = fakeStorage();
    // A real cursor, so the first poll's query is not `{}` (which made the old assertion vacuous).
    store.set("gumply:graph-moves:/vault", JSON.stringify({ epoch: "e1", lastSeq: 5 }));
    const queries: Array<{ since?: number; epoch?: string }> = [];
    const pending: Array<(feed: MovesFeedResponse) => void> = [];
    const poller = createMovesPoller({
      vault: () => "/vault",
      fetch: (query) => {
        queries.push(query);
        return new Promise<MovesFeedResponse>((resolve) => pending.push(resolve));
      },
      apply: () => undefined,
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    poller.poll();
    expect(queries).toEqual([{ since: 5, epoch: "e1" }]);
    poller.baseline();
    expect(queries).toHaveLength(1); // in flight: queued, not dropped
    pending.shift()!(response({ reset: true, seq: 6 }));
    await settle();
    expect(queries).toHaveLength(2);
    expect(queries[1]).toEqual({}); // the queued baseline ran
  });

  it("a refetch clears only the carries it started with (#h6pzsd34 review)", () => {
    const first = { from: "Alpha", to: "Alpha synced" };
    const second = { from: "Beta", to: "Beta synced" };
    // The fetch started while `first` was protected; `second` arrived after it began.
    expect(remainingCarried([first, second], [first])).toEqual([second]);
    // A fetch that covered both clears both.
    expect(remainingCarried([first, second], [first, second])).toEqual([]);
  });

  it("protects a carried pin from the stale model's prune and count (#h6pzsd34/#kb4dwzxq)", () => {
    // The graph model was loaded before the rename: it only knows "Hub".
    const exists = (id: string) => id === "Hub";
    const carries = [{ from: "Gamma", to: "Gamma synced" }];
    // The carried id (and a carried folder's sub-pages) count as live until the model refreshes.
    expect(carriedPinLive("Gamma synced", carries)).toBe(true);
    expect(carriedPinLive("Gamma synced/Child", carries)).toBe(true);
    const live = (id: string) => exists(id) || carriedPinLive(id, carries);
    expect(live("Gamma synced")).toBe(true);
    // Once the model has refreshed the carry list is cleared and the real ids decide.
    expect(carriedPinLive("Gamma synced", [])).toBe(false);
    expect(live("Gone")).toBe(false);
  });

  it("applies a remote pin change and ignores its own echo (#kb4dwzxq)", () => {
    const pins = new Map<string, readonly [number, number]>([["Here", [1, 1]]]);
    expect(handlePinsMessage(pins, { source: "other", change: { op: "pin", id: "Remote", x: 5, y: 6 } }, "me")).toBe(true);
    expect(pins.get("Remote")).toEqual([5, 6]);
    expect(handlePinsMessage(pins, { source: "me", change: { op: "unpin", id: "Here" } }, "me")).toBe(false);
    expect(pins.has("Here")).toBe(true);
    expect(handlePinsMessage(pins, { source: "other", change: { op: "unpin", id: "Here" } }, "me")).toBe(true);
    expect(pins.has("Here")).toBe(false);
  });

  it("carries a remote rename's pin, sub-pages included, and never re-posts it", () => {
    const pins = new Map<string, readonly [number, number]>([
      ["Garden", [0, 0]],
      ["Garden/Basil", [1, 1]],
      ["Garden/Basil/Notes", [2, 2]],
      ["Elsewhere", [3, 3]],
    ]);
    const carry = { source: "other", change: { op: "carry" as const, from: "Garden", to: "Outdoors/Garden" } };
    expect(handlePinsMessage(pins, carry, "me")).toBe(true);
    expect([...pins.keys()].sort()).toEqual(["Elsewhere", "Outdoors/Garden", "Outdoors/Garden/Basil", "Outdoors/Garden/Basil/Notes"]);
    // Applying it again changes nothing, and our own message is ignored: no echo.
    expect(handlePinsMessage(pins, carry, "me")).toBe(false);
    expect(handlePinsMessage(pins, carry, "other")).toBe(false);
    expect([...pins.keys()]).toHaveLength(4);
  });

  it("applies clear, restore and prune from another tab", () => {
    const pins = new Map<string, readonly [number, number]>([
      ["A", [1, 1]],
      ["B", [2, 2]],
    ]);
    expect(applyPinsChange(pins, { op: "prune", ids: ["A"] })).toBe(true);
    expect([...pins.keys()]).toEqual(["B"]);
    expect(applyPinsChange(pins, { op: "restore", pins: [["Undo", [3, 4]]] })).toBe(true);
    expect(pins.get("Undo")).toEqual([3, 4]);
    expect(applyPinsChange(pins, { op: "clear" })).toBe(true);
    expect(pins.size).toBe(0);
    // Malformed messages change nothing.
    expect(handlePinsMessage(pins, null, "me")).toBe(false);
    expect(handlePinsMessage(pins, { source: "other", change: { op: "pin", id: "X", x: "bad", y: 1 } }, "me")).toBe(false);
    expect(pins.size).toBe(0);
  });

  it("carries a folder page's pin to every sub-page, including non-ASCII names", () => {
    const store = fakeStorage();
    const pins = new Map<string, readonly [number, number]>([
      ["Сады", [0, 0]],
      ["Сады/Базилик", [1, 1]],
      ["Сады/Базилик/Заметки", [2, 2]],
    ]);
    const stop = onPinsCarried((from, to) => movePinIds(pins, from, to));
    try {
      applyMovesFeed(response({ moves: [{ seq: 1, from: "Сады", id: "Улица/Сады", at }] }), "/vault");
    } finally {
      stop();
    }
    expect([...pins.keys()].sort()).toEqual(["Улица/Сады", "Улица/Сады/Базилик", "Улица/Сады/Базилик/Заметки"]);
    // The cursor is remembered per vault, so a reload resumes after the last move.
    expect(JSON.parse(store.get("gumply:graph-moves:/vault") ?? "null")).toEqual({ epoch: "e1", lastSeq: 3 });
  });
});
