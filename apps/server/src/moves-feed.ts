/**
 * #h6pzsd34: a small in-memory ring of recent renames and moves, so the app's
 * page-list poll can carry graph pins along for renames it did not make
 * itself (a board or database title, a conflict copy, Obsidian, MCP, another
 * window). Per server run: a rename made while Gumply was closed is not in the
 * ring, a known limit of this step (client `graph-pins-store`).
 *
 * A snapshot is sent percent-encoded in `X-Gumply-Moves`, like
 * `X-Gumply-Renaming`. `boot` names the server run, and each move has a
 * monotonic `seq`, so a client resumes after the last seq it saw without
 * losing two moves made in the same millisecond.
 */
import { randomBytes } from "node:crypto";
import type { PageId } from "@gumply/core";

export interface MovesFeedMove {
  /** Monotonic within one `boot`. */
  seq: number;
  event: "rename" | "move";
  from: PageId;
  id: PageId;
}

export interface MovesFeedSnapshot {
  boot: string;
  moves: MovesFeedMove[];
}

/** Keep at most this many moves in the ring (oldest dropped first). */
export const MAX_MOVES = 50;
/** Keep the encoded header small enough: about 4 KB, like other JSON headers. */
export const MAX_MOVES_BYTES = 4_000;

export class MovesFeed {
  /** A random id for this server run: a changed boot means the client starts over. */
  readonly boot = randomBytes(8).toString("hex");
  private seq = 0;
  private moves: MovesFeedMove[] = [];

  /** Record a rename or move; the same id on both sides records nothing. */
  note(event: "rename" | "move", from: PageId, to: PageId): MovesFeedMove | null {
    if (from === to) return null;
    const move: MovesFeedMove = { seq: (this.seq += 1), event, from, id: to };
    this.moves.push(move);
    if (this.moves.length > MAX_MOVES) this.moves.splice(0, this.moves.length - MAX_MOVES);
    return move;
  }

  /** The newest moves that fit the header, oldest first. */
  snapshot(): MovesFeedSnapshot {
    let moves = this.moves;
    while (moves.length > 0 && encode({ boot: this.boot, moves }).length > MAX_MOVES_BYTES) moves = moves.slice(1);
    return { boot: this.boot, moves: [...moves] };
  }
}

/** The header value for a snapshot. */
export function encodeMovesFeed(snapshot: MovesFeedSnapshot): string {
  return encode(snapshot);
}

function encode(snapshot: MovesFeedSnapshot): string {
  return encodeURIComponent(JSON.stringify(snapshot));
}
