/**
 * #fzp6zb3i: linking a folder uploads what only the folder has. In a vault that belongs to
 * someone else, its members then see those files, so the preview has to say so first.
 */
import type { LinkAction } from "./engine/link-plan.js";

export interface LinkSharing {
  /** The owner's email, or null when the server doesn't tell. */
  owner: string | null;
  /** The person's files that everyone in the vault will see. */
  files: string[];
}

/** What the app writes for itself in any vault it opens; drawings are the person's own. */
const ownFile = (path: string) => !path.startsWith(".gumply/") || path.startsWith(".gumply/ink/");

/** Undefined for the person's own vault, and when no file of theirs would be uploaded. */
export async function linkSharing(
  role: "owner" | "edit" | "read" | undefined,
  actions: readonly LinkAction[],
  members: () => Promise<ReadonlyArray<{ role: string; email?: string | null }>>,
): Promise<LinkSharing | undefined> {
  // An unknown role is not "mine": better one warning too many.
  if (role === "owner") return undefined;
  const files = actions
    .flatMap((action) => (action.action === "upload" || action.action === "conflict-copy" ? [action.localPath] : []))
    .filter(ownFile)
    .sort();
  if (files.length === 0) return undefined;
  const rows = await members().catch(() => []);
  return { owner: rows.find((row) => row.role === "owner")?.email ?? null, files };
}
