import { describe, expect, it } from "vitest";
import { memberRowText } from "../src/components/sync-member-row.js";

describe("Members row text", () => {
  it("separates the account, the pending state and the role", () => {
    expect(memberRowText("owner@example.com", null, "Owner")).toBe("owner@example.com · Owner");
    expect(memberRowText("invited@example.com", "Invited", "Can edit")).toBe("invited@example.com · Invited · Can edit");
  });
});
