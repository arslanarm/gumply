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
 * A local change in the outgoing direction. `byGumply` is decided on the
 * **hash of the bytes going into the commit**, never on a separate read or
 * History's source. `VaultStore.isGumplysBytes(path, hash, action)` says a
 * replace is Gumply's only via the `ownBytes` (wrote) record; a move is
 * Gumply's via `ownBytes` or `movedByUs`.
 */
export interface OutgoingChange {
  fileId: string;
  path: string;
  action: BrakeAction;
  byGumply: boolean;
  /** The local device's name, for the Review list. */
  device?: string;
}

export interface BrakeRound {
  /** This device's own side of the round; each pulled commit carries its own. */
  intent: IntentKind;
  /** Commits applied by this round (incoming). */
  commits: IncomingCommit[];
  /** File ids present locally before the round; a remote put to one replaces. */
  localFileIds: readonly string[];
  /** The local round's changes (outgoing). */
  outgoing: OutgoingChange[];
  /** The vault's synced file count, for the 20% rule. */
  syncedFiles: number;
  /** Path for a `remove` row (the manifest/index entry before the remove). */
  pathOf?: (fileId: string) => string | undefined;
}

export interface BrakeAssessment {
  items: BrakeItem[];
  count: number;
  /** The local side is a first upload (`initial`) or a key rotation: listed, never counted towards a trip. */
  exempt: boolean;
  trips: boolean;
}

const EXEMPT: readonly IntentKind[] = ["initial", "rotate"];

function incomingItems(round: BrakeRound): BrakeItem[] {
  const local = new Set(round.localFileIds);
  const items: BrakeItem[] = [];
  for (const commit of round.commits) {
    // Only this commit: the others, and the local changes, still count.
    if (commit.intent === "rotate") continue;
    // A real first upload only adds or replaces files. Older versions could send
    // a mass delete as `initial`, so anything else in it counts.
    const initial = commit.intent === "initial";
    const device = commit.author.deviceName;
    if (commit.intent === "rename") {
      // Grouping covers moves and link-rewrite puts; a delete or remove inside
      // a rename commit is still counted on its own.
      let grouped: BrakeItem | null = null;
      for (const change of commit.changes) {
        if (change.op === "move" && isTrashPath(change.path)) {
          items.push({ fileId: change.fileId, path: change.path, action: "delete", device });
        } else if (change.op === "remove") {
          items.push({ fileId: change.fileId, path: round.pathOf?.(change.fileId) ?? "", action: "remove", device });
        } else if (change.op === "put" || change.op === "move") {
          grouped ??= {
            fileId: change.fileId,
            path: change.path,
            action: "move",
            device,
          };
        }
      }
      if (grouped) items.push(grouped);
      continue;
    }
    for (const change of commit.changes) {
      switch (change.op) {
        case "put":
          // A new remote file is a download, not a mass replace.
          if (!initial && local.has(change.fileId)) items.push({ fileId: change.fileId, path: change.path, action: "replace", device });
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
          items.push({ fileId: change.fileId, path: round.pathOf?.(change.fileId) ?? "", action: "remove", device });
          break;
        case "dir":
        case "rmdir":
          break;
      }
    }
  }
  return items;
}

function itemOf(change: OutgoingChange, round: BrakeRound): BrakeItem {
  return {
    fileId: change.fileId,
    path: change.path || (change.action === "remove" ? round.pathOf?.(change.fileId) ?? "" : ""),
    action: change.action,
    device: change.device ?? "local",
  };
}

function outgoingItems(round: BrakeRound): BrakeItem[] {
  const items: BrakeItem[] = [];
  for (const change of round.outgoing) {
    // §8 (lead's ruling): outside moves count like outside replaces; Gumply's
    // own moves do not.
    if ((change.action === "move" || change.action === "replace") && change.byGumply) continue;
    items.push(itemOf(change, round));
  }
  return items;
}

/** The local rename round is one move item; its deletes/removes stay separate. */
function localItems(round: BrakeRound): BrakeItem[] {
  if (round.intent !== "rename") return outgoingItems(round);
  const items: BrakeItem[] = [];
  let grouped: BrakeItem | null = null;
  for (const change of round.outgoing) {
    if (change.action === "delete" || change.action === "remove") items.push(itemOf(change, round));
    else grouped ??= { fileId: change.fileId, path: change.path, action: "move", device: change.device ?? "local" };
  }
  if (grouped) items.push(grouped);
  return items;
}

/** Count, Review list and the trip rule for one round. */
export function assessRound(round: BrakeRound): BrakeAssessment {
  const exempt = EXEMPT.includes(round.intent);
  // §8: each side is decided on its own. `round.intent` exempts or groups only
  // the local side; a pulled commit is exempt by its own intent.
  const incoming = incomingItems(round);
  const items = [...incoming, ...localItems(round)];
  return { items, count: items.length, exempt, trips: trips(exempt ? incoming.length : items.length, round.syncedFiles) };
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

/** Resume from the paused banner. */
export function resume(): BrakeState {
  return { status: "running" };
}
