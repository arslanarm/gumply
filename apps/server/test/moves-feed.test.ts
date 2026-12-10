import { describe, expect, it } from "vitest";
import { encodeMovesFeed, MAX_MOVES, MAX_MOVES_BYTES, MovesFeed } from "../src/moves-feed";

// #h6pzsd34: the in-memory ring of recent renames/moves behind `X-Gumply-Moves`.
describe("moves feed (#h6pzsd34)", () => {
  it("numbers moves in order, per server run, and ignores the same id", () => {
    const feed = new MovesFeed();
    expect(feed.note("rename", "Old", "New")).toMatchObject({ seq: 1, event: "rename", from: "Old", id: "New" });
    expect(feed.note("move", "New", "Folder/New")).toMatchObject({ seq: 2, event: "move" });
    expect(feed.note("rename", "Same", "Same")).toBeNull();
    expect(feed.snapshot()).toEqual({
      boot: feed.boot,
      moves: [
        { seq: 1, event: "rename", from: "Old", id: "New" },
        { seq: 2, event: "move", from: "New", id: "Folder/New" },
      ],
    });
    // Two runs get different boots, so a client starts the ring over.
    expect(new MovesFeed().boot).not.toBe(feed.boot);
  });

  it("keeps a bounded, newest window of moves", () => {
    const feed = new MovesFeed();
    for (let i = 0; i < MAX_MOVES + 7; i += 1) feed.note("rename", "o", "n");
    const { moves } = feed.snapshot();
    // Never more than the count cap, and only the newest survive (the byte cap may trim further).
    expect(moves.length).toBeLessThanOrEqual(MAX_MOVES);
    expect(moves.length).toBeGreaterThan(0);
    expect(moves[0]!.seq).toBeGreaterThan(1);
    expect(moves.at(-1)!.seq).toBe(MAX_MOVES + 7);
  });

  it("drops the oldest moves until the encoded header fits the byte cap", () => {
    const feed = new MovesFeed();
    const long = "x".repeat(200);
    for (let i = 0; i < MAX_MOVES; i += 1) feed.note("rename", `${long}/${i}`, `${long}/new-${i}`);
    const snapshot = feed.snapshot();
    expect(encodeMovesFeed(snapshot).length).toBeLessThanOrEqual(MAX_MOVES_BYTES);
    expect(snapshot.moves.length).toBeGreaterThan(0);
    expect(snapshot.moves.length).toBeLessThan(MAX_MOVES);
    // Nothing before the oldest kept move leaked into the snapshot.
    expect(snapshot.moves[0]!.seq).toBeGreaterThan(1);
  });
});
