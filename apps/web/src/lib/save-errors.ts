import { ApiRequestError } from "../api/client.js";

/** Why a save failed, when the save bar has a dedicated localized message for it. */
export type SaveErrorReason = "readOnly" | "conflictCopyFailed";

/**
 * #bajn9rna read-only files and #t8kz5pv7 Keep-mine copy failures get their own message; any other
 * failed save keeps the generic "Couldn't save".
 */
export function saveErrorReason(error: unknown): SaveErrorReason | null {
  if (!(error instanceof ApiRequestError)) return null;
  if (error.status === 423) return "readOnly";
  if (error.reason === "conflict-copy-kept-failed") return "conflictCopyFailed";
  return null;
}
