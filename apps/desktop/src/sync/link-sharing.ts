/**
 * #fzp6zb3i: linking a folder uploads what only the folder has. In a vault that belongs to
 * someone else, its members then see those files, so the preview has to say so first.
 */
import type { LinkAction } from "./engine/link-plan.js";
import type { Remote } from "./engine/remote.js";

export interface LinkSharing {
  /** The owner's email, or null when the server doesn't tell. */
  owner: string | null;
  /** The person's files that everyone in the vault will see. */
  files: string[];
}

/** What the app writes for itself in any vault it opens; drawings are the person's own. */
const ownFile = (path: string) => !path.startsWith(".gumply/") || path.startsWith(".gumply/ink/");

/** The person's files that only this folder has, or has in another version. */
const ownFiles = (actions: readonly LinkAction[]) =>
  actions
    .flatMap((action) => (action.action === "upload" || action.action === "conflict-copy" ? [action.localPath] : []))
    .filter(ownFile)
    .sort();

/** Undefined for the person's own vault, and when no file of theirs would be uploaded. */
export async function linkSharing(
  role: "owner" | "edit" | "read" | undefined,
  actions: readonly LinkAction[],
  members: () => Promise<ReadonlyArray<{ role: string; email?: string | null }>>,
): Promise<LinkSharing | undefined> {
  // An unknown role is not "mine": better one warning too many.
  // A reader uploads nothing: see `linkReadOnly`.
  if (role === "owner" || role === "read") return undefined;
  const files = ownFiles(actions);
  if (files.length === 0) return undefined;
  const rows = await members().catch(() => []);
  return { owner: rows.find((row) => row.role === "owner")?.email ?? null, files };
}

export interface LinkReadOnly {
  /** The person's files that stay on this computer. */
  files: string[];
}

/** #crqrgwiu: a reader's link only downloads. Undefined for everyone else. */
export function linkReadOnly(role: "owner" | "edit" | "read" | undefined, actions: readonly LinkAction[]): LinkReadOnly | undefined {
  return role === "read" ? { files: ownFiles(actions) } : undefined;
}

const ROLE_REQUIRED = "vault_role_required";

/** The server would refuse a reader's files anyway; this way they are never sent. */
export function withoutUploads(remote: Remote): Remote {
  const refuse = async (): Promise<never> => {
    throw Object.assign(new Error(ROLE_REQUIRED), { code: ROLE_REQUIRED, status: 403 });
  };
  return { ...remote, putBlob: refuse, putBlobStream: refuse, postCommit: refuse };
}

/**
 * A link uploads last, when the binding and the downloaded files are already in place. Without the
 * right to upload it is therefore done: the next round finishes it and lists the files as not synced.
 */
export function ignoreRefusedUpload(error: unknown): void {
  if ((error as { code?: unknown } | null)?.code !== ROLE_REQUIRED) throw error;
}
