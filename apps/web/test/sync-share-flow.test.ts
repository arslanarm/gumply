import { describe, expect, it } from "vitest";
import { canAccept, canInvite, codeText, memberLabel, roleLabelKey, shareErrorKey } from "../src/lib/sync-share-flow.js";

describe("U8 sharing flow state", () => {
  it("maps each bridge error to its own message", () => {
    expect(shareErrorKey("member_key_mismatch")).toBe("settings.sync.share.mismatch");
    expect(shareErrorKey("wrapping_incomplete")).toBe("settings.sync.share.finishing");
    expect(shareErrorKey("account_not_found")).toBe("settings.sync.share.notFound");
    expect(shareErrorKey("member_code_required")).toBe("settings.sync.share.confirmRequired");
    expect(shareErrorKey("invite_not_found")).toBe("settings.sync.share.inviteGone");
    expect(shareErrorKey("already_member")).toBe("settings.sync.share.alreadyMember");
    expect(shareErrorKey("sharing_unavailable")).toBe("settings.sync.share.unavailable");
    expect(shareErrorKey("folder_in_vault")).toBe("settings.sync.share.folderInVault");
    expect(shareErrorKey("folder_synced")).toBe("settings.sync.share.folderSynced");
    expect(shareErrorKey("folder_gone")).toBe("settings.sync.share.folderGone");
    expect(shareErrorKey("folder_not_writable")).toBe("settings.sync.share.folderNotWritable");
    expect(shareErrorKey("folder_needed")).toBe("settings.sync.share.folderNeeded");
    expect(shareErrorKey("weird")).toBe("settings.sync.error");
  });

  it("keeps Invite and Accept disabled until the code is confirmed", () => {
    expect(canInvite({ accountId: "a", confirmed: false, role: "edit" })).toBe(false);
    expect(canInvite({ accountId: null, confirmed: true, role: "edit" })).toBe(false);
    expect(canInvite({ accountId: "a", confirmed: true, role: "edit" })).toBe(true);
    expect(canInvite({ accountId: "a", confirmed: true, role: "read" })).toBe(true);
    expect(canAccept({ inviteId: "i", confirmed: false })).toBe(false);
    expect(canAccept({ inviteId: null, confirmed: true })).toBe(false);
    expect(canAccept({ inviteId: "i", confirmed: true })).toBe(true);
  });

  it("shows the words as text and labels members", () => {
    expect(codeText({ words: ["play", "clock", "load", "runway", "assault", "truly"], qr: "gumply-member:v1:x" })).toBe(
      "play clock load runway assault truly",
    );
    expect(memberLabel({ accountId: "a1", role: "read", state: "active", email: "a@example.test" })).toBe("a@example.test");
    expect(memberLabel({ accountId: "a1", role: "read", state: "active" })).toBe("a1");
    expect(roleLabelKey("owner")).toBe("settings.sync.share.roleOwner");
    expect(roleLabelKey("read")).toBe("settings.sync.share.roleRead");
  });
});
