/**
 * #h6pzsd34: a small in-memory ring of recent renames and moves behind
 * `GET /api/moves`, so the app's graph pins follow a page renamed by a board or
 * database title, a conflict copy, Obsidian, MCP or another window.
 *
 * Per server run: a rename made while Gumply was closed is not in the ring, a
 * known limit of this step. `epoch` names the server run; each move has a
 * monotonic `seq`, so two moves in one millisecond are both delivered.
 */
import { randomBytes } from "node:crypto";
import type { PageId } from "@gumply/core";

export interface MovesFeedMove {
  /** Monotonic within one `epoch`. */
  seq: number;
  from: PageId;
  id: PageId;
  at: string;
}

export interface MovesFeedResponse {
  /** This server run; a changed epoch makes a client's `since` meaningless. */
  epoch: string;
  /** The newest seq; also the cursor a reset response sets. */
  seq: number;
  /** Moves newer than `since`, oldest first (possibly empty on a reset). */
  moves: MovesFeedMove[];
  /**
   * True when the client's cursor is too old (the ring dropped entries it
   * never saw), from another epoch, or absent: it must not apply partial
   * moves. The client then just re-checks its pins by existence.
   */
  reset: boolean;
}

/** Keep at most this many recent moves (oldest dropped first). */
export const MAX_MOVES = 500;

export class MovesFeed {
  /** A random id for this server run. */
  readonly epoch = randomBytes(8).toString("hex");
  private seq = 0;
  private moves: MovesFeedMove[] = [];

  /** Record a rename or move; the same id on both sides records nothing. */
  note(from: PageId, to: PageId, at: string): MovesFeedMove | null {
    if (from === to) return null;
    const move: MovesFeedMove = { seq: (this.seq += 1), from, id: to, at };
    this.moves.push(move);
    if (this.moves.length > MAX_MOVES) this.moves.splice(0, this.moves.length - MAX_MOVES);
    return move;
  }

  /**
   * The moves a client with `since`/`epoch` has not seen. A `since` older than
   * the ring's oldest entry (or from another epoch, or absent) is a reset: the
   * client cannot apply the ring, so it re-checks its pins by existence.
   */
  snapshot(query: { since?: number | undefined; epoch?: string | undefined } = {}): MovesFeedResponse {
    const { since, epoch } = query;
    const oldest = this.moves[0]?.seq ?? this.seq + 1;
    const reset =
      since === undefined ||
      !Number.isInteger(since) ||
      since < 0 ||
      since > this.seq ||
      since < oldest - 1 ||
      (epoch !== undefined && epoch !== this.epoch);
    const moves = reset ? [] : this.moves.filter((move) => move.seq > since);
    return { epoch: this.epoch, seq: this.seq, moves, reset };
  }
}
