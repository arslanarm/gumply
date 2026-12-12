/**
 * L-W1 rejoin pruning rule 2 (`plan/sync-live` L-W1, §15.7 item 10): an outbox
 * entry whose update does not change the server state any more is already stored
 * (it may have been compacted into a snapshot), so it can be dropped. This also
 * covers the case where the replay counter rule cannot see the entry.
 *
 * The server state is given as one encoded Yjs update (a fresh doc with the
 * snapshot plus the replayed updates applied). Each entry is probed against a
 * copy of that state: if applying it leaves the state vector unchanged, it is
 * contained already.
 */
import * as Y from "yjs";

export interface StateVectorPruneEntry {
  id: string;
  update: Uint8Array;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** The server state a joiner got: apply the snapshot then the replayed updates to one doc. */
export function serverStateUpdate(snapshot: Uint8Array | null, updates: readonly Uint8Array[]): Uint8Array {
  const doc = new Y.Doc();
  try {
    if (snapshot) Y.applyUpdate(doc, snapshot);
    for (const update of updates) Y.applyUpdate(doc, update);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/**
 * Ids of outbox entries whose update is already contained in the server state. Entries are probed in
 * outbox order on one document that keeps what was kept so far: what is typed while cut off is a
 * chain of deltas, each needing the one before (#k45ep9f4). An update Yjs can't apply yet (pending,
 * for want of an earlier one) is not known to be stored.
 */
export function pruneByStateVector(
  entries: readonly StateVectorPruneEntry[],
  serverState: Uint8Array,
): string[] {
  const stored: string[] = [];
  const probe = new Y.Doc();
  try {
    Y.applyUpdate(probe, serverState);
    for (const entry of entries) {
      try {
        const before = Y.encodeStateVector(probe);
        Y.applyUpdate(probe, entry.update);
        const after = Y.encodeStateVector(probe);
        if (sameBytes(before, after) && probe.store.pendingStructs === null) stored.push(entry.id);
      } catch {
        // A corrupt entry is not known to be stored; keep it for the conflict path.
      }
    }
  } finally {
    probe.destroy();
  }
  return stored;
}
