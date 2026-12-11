import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { answerHeld, holdBack, ownHeldFiles, type HeldFile, type HoldCandidate } from "@gumply/sync-engine";

const change = (path: string, hash: string | null = "h1", over: Partial<HoldCandidate> = {}): HoldCandidate => ({ id: path, path, hash, action: "upload", fresh: true, ...over });
const held = (path: string, hash: string | null = "h1", over: Partial<HeldFile> = {}): HeldFile => ({ path, hash, action: "upload", ask: false, ...over });
/** What is in the folder: a path with the bytes "h1", or with others. */
const on = (...files: Array<string | [string, string]>) => new Map(files.map((file) => (typeof file === "string" ? [file, "h1"] : file)));

describe("what stays here after a reader becomes an editor (#v6nns3e8)", () => {
  it("the first round holds every local change and asks", () => {
    const result = holdBack([], [change("Diary.md"), change("Plan.md", null, { action: "delete", fresh: false })], on("Diary.md"), true);
    expect([...result.ids]).toEqual(["Diary.md", "Plan.md"]);
    expect(result.files.every((file) => file.ask)).toBe(true);
  });

  it("later rounds let other files go, and don't ask again about an unchanged one", () => {
    const result = holdBack([held("Diary.md")], [change("Diary.md"), change("New.md", "h2")], on("Diary.md", ["New.md", "h2"]), false);
    expect([...result.ids]).toEqual(["Diary.md"]);
    expect(result.files).toEqual([held("Diary.md")]);
  });

  it("asks again once a kept file changes", () => {
    const result = holdBack([held("Diary.md")], [change("Diary.md", "h2")], on(["Diary.md", "h2"]), false);
    expect(result.files).toEqual([held("Diary.md", "h2", { ask: true })]);
  });

  it("a kept file stays kept when it is renamed or put in Trash, with the Trash note that names it", () => {
    const paths = [".trash/t1/Diary.md", ".trash/t1/meta.json"];
    const result = holdBack([held("Diary.md")], [change(paths[0]!), change(paths[1]!, "m")], on(paths[0]!, [paths[1]!, "m"]), false);
    expect([...result.ids]).toEqual(paths);
    expect(ownHeldFiles(result.files)).toEqual([held(".trash/t1/Diary.md")]);
  });

  it("a file renamed and edited between two rounds is asked about, not sent", () => {
    const result = holdBack([held("Diary.md")], [change("Journal.md", "h2")], on(["Journal.md", "h2"]), false);
    expect([...result.ids]).toEqual(["Journal.md"]);
    expect(result.files).toContainEqual(held("Journal.md", "h2", { ask: true }));
  });

  it("a kept file that went away is still known when it comes back", () => {
    const gone = holdBack([held("Diary.md")], [], on(), false).files;
    expect(ownHeldFiles(gone)).toEqual([]);
    // New files of later rounds don't wait for it.
    expect(holdBack(gone, [change("New.md", "h2")], on(["New.md", "h2"]), false).ids.size).toBe(0);
    expect([...holdBack(gone, [change("Diary.md")], on("Diary.md"), false).ids]).toEqual(["Diary.md"]);
  });

  it("forgets a file that is the same as on the server now", () => {
    expect(holdBack([held("Plan.md")], [], on("Plan.md"), false).files).toEqual([]);
  });

  it("Gumply's own files wait with the person's, and alone they don't", () => {
    const own = change(".gumply/types.json", "s");
    expect(holdBack([], [own, change("Diary.md")], on(own.path, "Diary.md"), true).ids.size).toBe(2);
    expect(holdBack([], [own], on(own.path), true)).toEqual({ ids: new Set(), files: [] });
    expect(holdBack([], [change(".gumply/ink/a.json")], on(".gumply/ink/a.json"), true).ids.size).toBe(1);
  });

  it("a file made in a kept empty folder is an ordinary new file", () => {
    expect(holdBack([held("Ideas/", "")], [change("Ideas/One.md", "h2")], on(["Ideas/One.md", "h2"]), false).ids.size).toBe(0);
  });

  it("an answer covers only the files that were shown", () => {
    const files = [held("A.md", "a", { ask: true }), held("B.md", "b", { ask: true })];
    expect(answerHeld(files, { upload: true, files: ["A.md"] })).toEqual([files[1]]);
    expect(answerHeld(files, { upload: false, files: ["A.md"] })).toEqual([held("A.md", "a"), files[1]]);
    const trashed = [held(".trash/t1/A.md"), held(".trash/t1/meta.json", "m"), held(".trash/t2/meta.json", "n")];
    expect(answerHeld(trashed, { upload: true, files: [".trash/t1/A.md"] })).toEqual([trashed[2]]);
  });

  it("follows the bytes when another file took the old path, and asks about a copy", () => {
    const taken = holdBack([held("Diary.md")], [change("Old diary.md"), change("Diary.md", "h2")], on("Old diary.md", ["Diary.md", "h2"]), false);
    expect(taken.files).toEqual([held("Diary.md", "h2", { ask: true }), held("Old diary.md")]);
    const copied = holdBack([held("Diary.md")], [change("Diary.md"), change("Diary 2.md")], on("Diary.md", "Diary 2.md"), false);
    expect(copied.files).toEqual([held("Diary 2.md", "h1", { ask: true }), held("Diary.md")]);
  });

  it("a held empty page doesn't hold every new empty page, but can be renamed", () => {
    const empty = createHash("sha256").digest("hex");
    const before = [held("Untitled.md", empty)];
    expect([...holdBack(before, [change("Untitled.md", empty), change("New.md", empty)], on(["Untitled.md", empty], ["New.md", empty]), false).ids]).toEqual(["Untitled.md"]);
    expect(holdBack(before, [change("New.md", empty)], on(["New.md", empty]), false).files).toEqual([held("New.md", empty)]);
  });

  it("a kept rename of a synced page asks again when it is renamed once more, and holds no other file", () => {
    const row = { fresh: false, id: "f1", action: "move" as const };
    const kept = held("Mine.md", "h1", { action: "move", id: "f1" });
    const again = holdBack([kept], [change("Mine 2.md", "h1", row), change("New.md", "h2")], on("Mine 2.md", ["New.md", "h2"]), false);
    expect([...again.ids]).toEqual(["f1"]);
    expect(again.files).toEqual([{ ...kept, path: "Mine 2.md", ask: true }]);
    // Renamed back: the same as on the server.
    expect(holdBack([kept], [], on("Plan.md"), false).files).toEqual([]);
  });

  it("another person's copy stays here without being counted, until it is changed", () => {
    const copy = held("Plan (copy).md", "h1", { copy: true });
    const same = holdBack([copy], [change(copy.path)], on(copy.path), false);
    expect(same).toEqual({ ids: new Set([copy.path]), files: [copy] });
    expect(ownHeldFiles(same.files)).toEqual([]);
    // The conflict copy an upload makes for everyone has the same bytes.
    expect(holdBack([copy], [change(copy.path), change("Plan (copy) 2.md")], on(copy.path, "Plan (copy) 2.md"), false).ids).toEqual(new Set([copy.path]));
    expect(holdBack([copy], [change(copy.path, "h2")], on([copy.path, "h2"]), false).files).toEqual([held(copy.path, "h2", { ask: true })]);
  });
});
