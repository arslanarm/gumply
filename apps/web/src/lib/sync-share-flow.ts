/** U8: the pure state helpers behind the sharing UI. */
import type { SyncMember, SyncMemberCode } from "./sync-bridge.js";

export type ShareErrorKey =
  | "settings.sync.share.notFound"
  | "settings.sync.share.badEmail"
  | "settings.sync.share.confirmRequired"
  | "settings.sync.share.mismatch"
  | "settings.sync.share.finishing"
  | "settings.sync.share.inviteGone"
  | "settings.sync.share.alreadyMember"
  | "settings.sync.share.unavailable"
  | "settings.sync.share.folderInVault"
  | "settings.sync.share.folderSynced"
  | "settings.sync.share.folderNeeded"
  | "settings.sync.share.folderGone"
  | "settings.sync.share.folderNotWritable"
  | "settings.sync.error";

export function shareErrorKey(code: string | undefined): ShareErrorKey {
  switch (code) {
    case "account_not_found":
    case "member_not_found":
      return "settings.sync.share.notFound";
    case "bad_email":
      return "settings.sync.share.badEmail";
    case "member_code_required":
      return "settings.sync.share.confirmRequired";
    case "member_key_mismatch":
      return "settings.sync.share.mismatch";
    case "wrapping_incomplete":
      return "settings.sync.share.finishing";
    case "invite_not_found":
      return "settings.sync.share.inviteGone";
    case "already_member":
      return "settings.sync.share.alreadyMember";
    case "sharing_unavailable":
      return "settings.sync.share.unavailable";
    case "folder_in_vault":
      return "settings.sync.share.folderInVault";
    case "folder_synced":
      return "settings.sync.share.folderSynced";
    case "folder_needed":
      return "settings.sync.share.folderNeeded";
    case "folder_gone":
      return "settings.sync.share.folderGone";
    case "folder_not_writable":
      return "settings.sync.share.folderNotWritable";
    default:
      return "settings.sync.error";
  }
}

/** The words, readable as text (never only the QR). */
export function codeText(code: SyncMemberCode): string {
  return code.words.join(" ");
}

/** The owner may send the invite only after confirming the code. */
export function canInvite(input: { accountId: string | null; confirmed: boolean; role: "edit" | "read" }): boolean {
  return Boolean(input.accountId) && input.confirmed && (input.role === "edit" || input.role === "read");
}

/** The invitee may accept only after confirming the code. */
export function canAccept(input: { inviteId: string | null; confirmed: boolean }): boolean {
  return Boolean(input.inviteId) && input.confirmed;
}

export function memberLabel(member: SyncMember): string {
  return member.email ?? member.accountId;
}

export function roleLabelKey(role: SyncMember["role"]): "settings.sync.share.roleOwner" | "settings.sync.share.roleEdit" | "settings.sync.share.roleRead" {
  if (role === "owner") return "settings.sync.share.roleOwner";
  return role === "read" ? "settings.sync.share.roleRead" : "settings.sync.share.roleEdit";
}

