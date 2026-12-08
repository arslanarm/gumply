/**
 * The mass-change brake (`spec/sync-manifest` §8, plan/sync §1.4): count one
 * round's incoming and outgoing changes, trip at ≥10 and (>50 or >20% of the
 * vault), and carry the pending round for Review/Continue/Stop. Pure: E7 owns
 * reading commits/decisions and writing state.json.
 */
import type { Change, IntentKind } from "./types.js";
import { isTrashPath } from "./decide.js";

export const BRAKE_FLOOR = 10;
export const BRAKE_ABSOLUTE = 50;
export const BRAKE_FRACTION = 0.2;

export type BrakeAction = "replace" | "delete" | "move" | "remove";

/** One row of the Review list: file, action, device. */
export interface BrakeItem {
  fileId: string;
  path: string;
  action: BrakeAction;
  device: string;
}

export interface IncomingCommit {
  intent: IntentKind;
  author: { deviceName: string };
  changes: Change[];
}

/**
 * A local change in the outgoing direction. `writtenByGumply` comes from the
 * vault store's own-bytes record (§7.4/E5: `noteBytes(..., true)` /
 * `ownBytes`) or from History's source; only a replace that is not ours is a
 * mass change.
 */
export interface OutgoingChange {
  fileId: string;
  path: string;
  action: BrakeAction;
  writtenByGumply: boolean;
  /** The local device's name, for the Review list. */
  device?: string;
}

export interface BrakeRound {
  intent: IntentKind;
  /** Commits applied by this round (incoming). */
  commits: IncomingCommit[];
  /** File ids present locally before the round; a remote put to one replaces. */
  localFileIds: readonly string[];
  /** The local round's changes (outgoing). */
  outgoing: OutgoingChange[];
  /** The vault's synced file count, for the 20% rule. */
  syncedFiles: number;
}

export interface BrakeAssessment {
  items: BrakeItem[];
  count: number;
  /** First upload (`initial`) and a key rotation never trip. */
  exempt: boolean;
  trips: boolean;
}

const EXEMPT: readonly IntentKind[] = ["initial", "rotate"];

function incomingItems(round: BrakeRound): BrakeItem[] {
  const local = new Set(round.localFileIds);
  const items: BrakeItem[] = [];
  for (const commit of round.commits) {
    const device = commit.author.deviceName;
    if (commit.intent === "rename") {
      // Grouping: a rename commit is one item, however many links it rewrites.
      const first = commit.changes[0];
      items.push({
        fileId: first && "fileId" in first ? first.fileId : "",
        path: first && "path" in first ? first.path : "",
        action: "move",
        device,
      });
      continue;
    }
    for (const change of commit.changes) {
      switch (change.op) {
        case "put":
          // A new remote file is a download, not a mass replace.
          if (local.has(change.fileId)) items.push({ fileId: change.fileId, path: change.path, action: "replace", device });
          break;
        case "move":
          items.push({
            fileId: change.fileId,
            path: change.path,
            action: isTrashPath(change.path) ? "delete" : "move",
            device,
          });
          break;
        case "remove":
          items.push({ fileId: change.fileId, path: "", action: "remove", device });
          break;
        case "dir":
        case "rmdir":
          break;
      }
    }
  }
  return items;
}

function outgoingItems(round: BrakeRound): BrakeItem[] {
  const items: BrakeItem[] = [];
  for (const change of round.outgoing) {
    // Outgoing moves are not in §8's outgoing list.
    if (change.action === "move") continue;
    if (change.action === "replace" && change.writtenByGumply) continue;
    items.push({ fileId: change.fileId, path: change.path, action: change.action, device: change.device ?? "local" });
  }
  return items;
}

/** Count, Review list and the trip rule for one round. */
export function assessRound(round: BrakeRound): BrakeAssessment {
  const exempt = EXEMPT.includes(round.intent);
  if (round.intent === "rename") {
    // A local rename round is one item, like a rename commit.
    const first = round.commits[0]?.changes[0] ?? null;
    const items: BrakeItem[] = [
      {
        fileId: first && "fileId" in first ? first.fileId : "",
        path: first && "path" in first ? first.path : "",
        action: "move",
        device: round.commits[0]?.author.deviceName ?? "local",
      },
    ];
    return { items, count: items.length, exempt, trips: !exempt && trips(items.length, round.syncedFiles) };
  }
  const items = [...incomingItems(round), ...outgoingItems(round)];
  const count = items.length;
  return { items, count, exempt, trips: !exempt && trips(count, round.syncedFiles) };
}

/** count ≥ 10 AND (count > 50 OR count > 20% of the vault). */
export function trips(count: number, syncedFiles: number): boolean {
  if (count < BRAKE_FLOOR) return false;
  // count > 20% without floating point: count * 5 > syncedFiles.
  return count > BRAKE_ABSOLUTE || count * 5 > syncedFiles;
}

/** The round held while the user decides; `round` is applied exactly on Continue. */
export interface PendingBrakeRound {
  items: BrakeItem[];
  round: BrakeRound;
}

export type BrakeState =
  | { status: "running" }
  | { status: "paused" }
  | { status: "pending"; pending: PendingBrakeRound };

/** What to persist in state.json when a round trips. */
export function pendingState(round: BrakeRound, assessment: BrakeAssessment): BrakeState {
  return { status: "pending", pending: { items: assessment.items, round } };
}

/** Continue: apply exactly the pending round, then run normally. */
export function continueRound(state: BrakeState): { state: BrakeState; round?: BrakeRound } {
  if (state.status !== "pending") return { state };
  return { state: { status: "running" }, round: state.pending.round };
}

/** Stop: pause the vault; nothing from the pending round is applied. */
export function stopRound(): BrakeState {
  return { status: "paused" };
}
