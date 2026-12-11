/** #fzp6zb3i: when linking a folder has to warn that others will see its files. */
import { describe, expect, it, vi } from "vitest";
import type { LinkAction } from "../../src/sync/engine/link-plan.js";
import { linkReadOnly, linkSharing } from "../../src/sync/link-sharing.js";

const remote = {} as Extract<LinkAction, { action: "download" }>["remote"];
const upload = (localPath: string): LinkAction => ({ action: "upload", path: localPath, localPath, localHash: "h" });
const members = async () => [{ role: "edit", email: "bob@example.test" }, { role: "owner", email: "ada@example.test" }];
const MINE = [upload("Diary.md"), upload("Journal/Day.md")];

describe("linking a folder with files to someone else's vault", () => {
  it("names the owner and every file the others will see", async () => {
    const changed: LinkAction = { action: "conflict-copy", path: "Plan.md", localPath: "Plan.md", remote, copyPath: "Plan (copy).md" };
    const rest: LinkAction[] = [
      { action: "adopt", path: "Same.md", localPath: "Same.md", fileId: "f" },
      { action: "download", path: "Theirs.md", remote },
      { action: "upload-dir", path: "Empty" },
    ];
    expect(await linkSharing("edit", [...MINE, changed, ...rest], members)).toEqual({ owner: "ada@example.test", files: ["Diary.md", "Journal/Day.md", "Plan.md"] });
    // A reader uploads nothing: the same files stay here (#crqrgwiu).
    expect(await linkSharing("read", [...MINE, changed, ...rest], members)).toBeUndefined();
    expect(linkReadOnly("read", [...MINE, changed, ...rest, upload(".gumply/graph.json")])).toEqual({ files: ["Diary.md", "Journal/Day.md", "Plan.md"] });
    expect(linkReadOnly("read", rest)).toEqual({ files: [] });
    for (const role of ["owner", "edit", undefined] as const) expect(linkReadOnly(role, MINE)).toBeUndefined();
  });

  it("doesn't warn for your own vault, and doesn't ask who is in it", async () => {
    const ask = vi.fn(members);
    expect(await linkSharing("owner", MINE, ask)).toBeUndefined();
    expect(ask).not.toHaveBeenCalled();
  });

  it("doesn't warn when no file would be uploaded", async () => {
    expect(await linkSharing("edit", [], members)).toBeUndefined();
    expect(await linkSharing("edit", [{ action: "adopt", path: "Same.md", localPath: "Same.md", fileId: "f" }, { action: "download", path: "Theirs.md", remote }], members)).toBeUndefined();
  });

  it("doesn't count what the app itself put in an empty vault, but does count drawings", async () => {
    expect(await linkSharing("edit", [upload(".gumply/demo-seeded.json")], members)).toBeUndefined();
    expect((await linkSharing("edit", [upload(".gumply/graph.json"), upload(".gumply/ink/a.json")], members))?.files).toEqual([".gumply/ink/a.json"]);
  });

  it("warns without a name when the owner isn't known", async () => {
    const unknown = { owner: null, files: ["Diary.md", "Journal/Day.md"] };
    expect(await linkSharing("edit", MINE, async () => { throw new Error("offline"); })).toEqual(unknown);
    expect(await linkSharing("edit", MINE, async () => [{ role: "owner" }])).toEqual(unknown);
    expect(await linkSharing(undefined, MINE, async () => [])).toEqual(unknown);
  });
});
