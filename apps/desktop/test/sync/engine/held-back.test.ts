import { describe, expect, it } from "vitest";
import { answerHeld, holdBack, ownHeldFiles, type HeldFile, type HoldCandidate } from "@gumply/sync-engine";

const change = (path: string, hash: string | null = "h1", over: Partial<HoldCandidate> = {}): HoldCandidate => ({ id: path, path, hash, action: "upload", fresh: true, ...over });
const held = (path: string, hash: string | null = "h1", over: Partial<HeldFile> = {}): HeldFile => ({ path, hash, action: "upload", ask: false, ...over });
const on = (...paths: string[]) => new Set(paths);

describe("what stays here after a reader becomes an editor (#v6nns3e8)", () => {
  it("the first round holds every local change and asks", () => {
    const result = holdBack([], [change("Diary.md"), change("Plan.md", null, { action: "delete", fresh: false })], on("Diary.md"), true);
    expect([...result.ids]).toEqual(["Diary.md", "Plan.md"]);
    expect(result.files.every((file) => file.ask)).toBe(true);
  });

  it("later rounds let other files go, and don't ask again about an unchanged one", () => {
    const result = holdBack([held("Diary.md")], [change("Diary.md"), change("New.md", "h2")], on("Diary.md", "New.md"), false);
    expect([...result.ids]).toEqual(["Diary.md"]);
    expect(result.files).toEqual([held("Diary.md")]);
  });

  it("asks again once a kept file changes", () => {
    const result = holdBack([held("Diary.md")], [change("Diary.md", "h2")], on("Diary.md"), false);
    expect(result.files).toEqual([held("Diary.md", "h2", { ask: true })]);
  });

  it("a kept file stays kept when it is renamed or put in Trash, with the Trash note that names it", () => {
    const paths = [".trash/t1/Diary.md", ".trash/t1/meta.json"];
    const result = holdBack([held("Diary.md")], [change(paths[0]!), change(paths[1]!, "m")], on(...paths), false);
    expect([...result.ids]).toEqual(paths);
    expect(ownHeldFiles(result.files)).toEqual([held(".trash/t1/Diary.md")]);
  });

  it("a file renamed and edited between two rounds is asked about, not sent", () => {
    const result = holdBack([held("Diary.md")], [change("Journal.md", "h2")], on("Journal.md"), false);
    expect([...result.ids]).toEqual(["Journal.md"]);
    expect(result.files).toContainEqual(held("Journal.md", "h2", { ask: true }));
  });

  it("a kept file that went away is still known when it comes back", () => {
    const gone = holdBack([held("Diary.md")], [], on(), false).files;
    expect(ownHeldFiles(gone)).toEqual([]);
    // New files of later rounds don't wait for it.
    expect(holdBack(gone, [change("New.md", "h2")], on("New.md"), false).ids.size).toBe(0);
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
    expect(holdBack([held("Ideas/", "")], [change("Ideas/One.md", "h2")], on("Ideas/One.md"), false).ids.size).toBe(0);
  });

  it("an answer covers only the files that were shown", () => {
    const files = [held("A.md", "a", { ask: true }), held("B.md", "b", { ask: true })];
    expect(answerHeld(files, { upload: true, files: ["A.md"] })).toEqual([files[1]]);
    expect(answerHeld(files, { upload: false, files: ["A.md"] })).toEqual([held("A.md", "a"), files[1]]);
    const trashed = [held(".trash/t1/A.md"), held(".trash/t1/meta.json", "m"), held(".trash/t2/meta.json", "n")];
    expect(answerHeld(trashed, { upload: true, files: [".trash/t1/A.md"] })).toEqual([trashed[2]]);
  });
});
