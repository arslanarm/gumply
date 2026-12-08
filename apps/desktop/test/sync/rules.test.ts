/** T1: one end-to-end test per plan/sync §1 rule on E7's two-device harness. */
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHistory, historyDir } from "../../../server/src/history.js";
import { DELETE_LOG_FILE } from "../../../server/src/delete-log.js";
import { decryptCommit } from "@gumply/sync-crypto";
import { encryptSnapshot } from "@gumply/sync-crypto";
import { encodeSnapshot, snapshotOf } from "../../src/sync/engine/manifest.js";
import { createRuleHarness, text, tree, vaultKey, type RuleHarness } from "./rules-harness.js";

let h: RuleHarness;
beforeEach(async () => {
  h = await createRuleHarness();
});
afterEach(async () => {
  await h.close();
});

const page = (lines: string[]) => lines.join("\n") + "\n";

describe("T1: plan/sync §1 rules", () => {
  it("§1.1 a fast-forward keeps the old bytes as before-sync History", async () => {
    const a = await h.device("A", { "Plan.md": "one\n" });
    const b = await h.device("B", { "Plan.md": "one\n" });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "two\n");
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("two\n");
    const { entries } = await readHistory(historyDir(b.root, "Plan"));
    expect(entries.some((entry) => entry.source === "sync" && entry.reason === "before-sync")).toBe(true);
    expect(entries.some((entry) => entry.source === "sync" && entry.reason === "sync")).toBe(true);
  });

  it("§6.4 an outside delete stays in Trash on every device", async () => {
    const a = await h.device("A", { "Plan.md": "outside\n" });
    const b = await h.device("B", { "Plan.md": "outside\n" });
    await a.sync.run();
    await b.sync.run();
    await unlink(join(a.root, "Plan.md"));
    const first = await a.sync.run();
    await b.sync.run();
    expect(first.uploaded).toBe(1);
    const aTrash = (await tree(a.root)).find((path) => path.startsWith(".trash/") && path.endsWith("Plan.md"))!;
    expect(await readFile(join(a.root, aTrash), "utf8")).toBe("outside\n");
    const bTrash = (await tree(b.root)).find((path) => path.startsWith(".trash/") && path.endsWith("Plan.md"))!;
    expect(await readFile(join(b.root, bTrash), "utf8")).toBe("outside\n");
    const again = await a.sync.run();
    expect(again.uploaded).toBe(0);
    await b.sync.run();
    expect(await readFile(join(b.root, bTrash), "utf8")).toBe("outside\n");
  });

  it("§6.4 offline rounds never upload a remove for a phantom row", { timeout: 30_000 }, async () => {
    let fail = true;
    const a = await h.device("A", { "pic.bin": "bytes\n" }, {
      wrapRemote: (base) => ({
        ...base,
        getBlob: async (...args: Parameters<NonNullable<typeof base.getBlob>>) => {
          if (fail) throw new Error("offline");
          return base.getBlob!(...args);
        },
      }),
    });
    const b = await h.device("B", { "pic.bin": "bytes\n" });
    await a.sync.run();
    await b.sync.run();
    await unlink(join(a.root, "pic.bin"));
    await a.sync.run();
    await b.sync.run();
    await a.sync.run();
    await a.sync.run();
    const rows = await h.db.query<{ seq: string; epoch: number; frame: Buffer }>("select seq, epoch, frame from vault_commits order by seq");
    let removes = 0;
    for (const row of rows.rows) {
      const plaintext = await decryptCommit({ vaultKey, epoch: row.epoch, vaultId: (await h.db.query<{ id: string }>("select id from vaults limit 1")).rows[0]!.id, seq: Number(row.seq), frame: row.frame } as never);
      const commit = JSON.parse(Buffer.from(plaintext).toString("utf8")) as { changes: Array<{ op: string }> };
      removes += commit.changes.filter((change) => change.op === "remove").length;
    }
    expect(removes).toBe(0);
    expect((await tree(b.root)).some((path) => path.startsWith(".trash/") && path.endsWith("pic.bin"))).toBe(true);
  });

  it("§6.4 an outside-deleted attachment is written into the author's Trash", async () => {
    const a = await h.device("A", { "pic.bin": "bytes\n" });
    const b = await h.device("B", { "pic.bin": "bytes\n" });
    await a.sync.run();
    await b.sync.run();
    await unlink(join(a.root, "pic.bin"));
    await a.sync.run();
    await b.sync.run();
    const trash = (await tree(a.root)).find((path) => path.startsWith(".trash/") && path.endsWith("pic.bin"))!;
    expect(await readFile(join(a.root, trash), "utf8")).toBe("bytes\n");
    expect((await a.sync.run()).uploaded).toBe(0);
  });

  it("§1.1 a remote delete lands in .trash/ and logs source sync", async () => {
    const a = await h.device("A", { "Plan.md": "gone\n" });
    const b = await h.device("B", { "Plan.md": "gone\n" });
    await a.sync.run();
    await b.sync.run();
    await unlink(join(a.root, "Plan.md"));
    await a.sync.run();
    await b.sync.run();
    const files = await tree(b.root);
    expect(files.some((path) => path.startsWith(".trash/") && path.endsWith("Plan.md"))).toBe(true);
    const log = (await text(join(b.root, DELETE_LOG_FILE))) ?? "";
    expect(log).toContain('"source":"sync"');
  });

  it("§1.2 edits to different lines merge", async () => {
    const base = page(["one", "two", "three", "four", "five"]);
    const a = await h.device("A", { "Plan.md": base });
    const b = await h.device("B", { "Plan.md": base });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), page(["ONE", "two", "three", "four", "five"]));
    await writeFile(join(b.root, "Plan.md"), page(["one", "two", "THREE", "four", "five"]));
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(page(["ONE", "two", "THREE", "four", "five"]));
  });

  it("§1.2 edits to the same line keep L and write a conflict copy of R", async () => {
    const base = page(["one", "two", "three"]);
    const a = await h.device("A", { "Plan.md": base });
    const b = await h.device("B", { "Plan.md": base });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), page(["ONE-A", "two", "three"]));
    await writeFile(join(b.root, "Plan.md"), page(["ONE-B", "two", "three"]));
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe(page(["ONE-B", "two", "three"]));
    const copy = (await tree(b.root)).find((path) => path.includes("Gumply sync conflict") && path.endsWith(".md"))!;
    expect(await readFile(join(b.root, copy), "utf8")).toContain("ONE-A");
  });

  it("§1.3 an edit beats a delete: remote delete then local edit", async () => {
    const a = await h.device("A", { "Plan.md": "base\n" });
    const b = await h.device("B", { "Plan.md": "base\n" });
    await a.sync.run();
    await b.sync.run();
    await unlink(join(b.root, "Plan.md"));
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "edited after delete\n");
    await a.sync.run();
    const back = await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("edited after delete\n");
    expect(back.notes.some((note) => note.kind === "came-back")).toBe(true);
  });

  it("§1.3 an edit beats a delete: local delete then remote edit", async () => {
    const a = await h.device("A", { "Plan.md": "base\n" });
    const b = await h.device("B", { "Plan.md": "base\n" });
    await a.sync.run();
    await b.sync.run();
    await unlink(join(a.root, "Plan.md"));
    await a.sync.run();
    await writeFile(join(b.root, "Plan.md"), "remote edit\n");
    await b.sync.run();
    const back = await a.sync.run();
    expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe("remote edit\n");
    expect(back.notes.some((note) => note.kind === "came-back")).toBe(true);
  });

  it("§1.3 a new file never shows the edit-beats-delete note", async () => {
    const a = await h.device("A", { "New.md": "new\n" });
    const outcome = await a.sync.run();
    expect(outcome.notes).toEqual([]);
  });

  it("§1.4 60 remote deletes trip the brake and apply nothing", { timeout: 30_000 }, async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 60; index += 1) files[`p${index}.md`] = `p${index}\n`;
    const a = await h.device("A", files);
    const b = await h.device("B", files);
    await a.sync.run();
    const before = await b.sync.run();
    const headBefore = JSON.parse(await readFile(join(b.binding, "index.json"), "utf8")).head.seq as number;
    for (const path of Object.keys(files)) await unlink(join(a.root, path));
    const deleting = await a.sync.run();
    if (deleting.paused || deleting.pending) await a.sync.continuePending();
    const outcome = await b.sync.run();
    expect(outcome.paused || outcome.pending).toBeTruthy();
    const headAfter = JSON.parse(await readFile(join(b.binding, "index.json"), "utf8")).head?.seq ?? headBefore;
    expect(headAfter).toBe(headBefore);
    expect(before.paused).toBe(false);
    for (const path of Object.keys(files)) expect(await text(join(b.root, path))).not.toBeNull();
  });

  it("§1.4 nine outside changes in a 12-file vault do not trip the brake; ten do", async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 12; index += 1) files[`p${index}.md`] = `p${index}\n`;
    const a = await h.device("A", files);
    await a.sync.run();
    for (let index = 0; index < 9; index += 1) await writeFile(join(a.root, `p${index}.md`), `edited ${index}\n`);
    const nine = await a.sync.run();
    expect(nine.paused).toBe(false);
    expect(nine.pending).toBeUndefined();
    for (let index = 0; index < 10; index += 1) await writeFile(join(a.root, `p${index}.md`), `second ${index}\n`);
    const ten = await a.sync.run();
    expect(ten.paused || ten.pending).toBeTruthy();
  });

  it("§1.5 clocks skewed by ±1 day and touched mtimes change nothing", async () => {
    const a = await h.device("A", { "Plan.md": "one\n" }, { now: () => new Date("2026-12-07T04:30:05Z") });
    const b = await h.device("B", { "Plan.md": "one\n" }, { now: () => new Date("2026-12-09T04:30:05Z") });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "edited\n");
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("edited\n");
    const headBefore = (await h.db.query<{ head: string }>("select head_seq::text as head from vaults limit 1")).rows[0]!.head;
    const { utimes } = await import("node:fs/promises");
    await utimes(join(a.root, "Plan.md"), new Date(), new Date());
    const touched = await a.sync.run();
    expect(touched.uploaded).toBe(0);
    expect((await h.db.query<{ head: string }>("select head_seq::text as head from vaults limit 1")).rows[0]!.head).toBe(headBefore);
  });

  it("§1.6 a long absence turns L ≠ B into a copy, never a merge", async () => {
    const a = await h.device("A", { "Plan.md": "v1\n", "Other.md": "other v1\n" });
    const b = await h.device("B", { "Plan.md": "v1\n", "Other.md": "other v1\n" });
    await a.sync.run();
    await b.sync.run();
    // Four more commits on A, then a snapshot at seq 5; B stays at seq 1.
    for (let index = 2; index <= 5; index += 1) {
      await writeFile(join(a.root, "Plan.md"), `v${index}\n`);
      await a.sync.run();
    }
    const statePath = join(a.binding, "state.json");
    const state = JSON.parse(await readFile(statePath, "utf8")) as { commitsSinceSnapshot: number };
    state.commitsSinceSnapshot = 500;
    await writeFile(statePath, JSON.stringify(state));
    await a.sync.run();
    await writeFile(join(a.root, "Other.md"), "other v2\n");
    await a.sync.run();
    // The real server prunes only commits BELOW the newest snapshot.
    await h.db.query("delete from vault_commits where seq < (select max(seq) from vault_snapshots)");
    await writeFile(join(b.root, "Plan.md"), "local edit\n");
    const outcome = await b.sync.run();
    expect(outcome.longAbsent).toBe(true);
    expect(await text(join(b.root, "Plan.md"))).toBe("local edit\n");
    expect((await tree(b.root)).some((path) => path.includes("Gumply sync conflict"))).toBe(true);
    expect(await text(join(b.root, "Other.md"))).toBe("other v2\n");
    const { entries } = await readHistory(historyDir(b.root, "Other"));
    expect(entries.some((entry) => entry.reason === "before-sync")).toBe(true);
  });

  it("§1.7 NFD and NFC names for the same bytes stay one file across A, B, A", async () => {
    const a = await h.device("A", { "Cafe\u0301.md": "same\n" });
    const b = await h.device("B", { "Caf\u00e9.md": "same\n" });
    await a.sync.run();
    await b.sync.run();
    await a.sync.run();
    expect((await tree(a.root)).some((path) => path.includes("Gumply sync conflict"))).toBe(false);
    expect((await tree(b.root)).some((path) => path.includes("Gumply sync conflict"))).toBe(false);
    expect((await tree(a.root)).includes("Cafe\u0301.md")).toBe(true);
    const manifest = await h.db.query<{ count: string }>("select count(*)::text as count from vault_commits");
    expect(Number(manifest.rows[0]!.count)).toBe(1);
    await writeFile(join(a.root, "Cafe\u0301.md"), "edited\n");
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Caf\u00e9.md"), "utf8")).toBe("edited\n");
  });

  it("§1.7 an NFD record-base keeps the observed localPath and the next round is a no-op", async () => {
    const a = await h.device("A", { "Cafe\u0301.md": "same\n" });
    await a.sync.run();
    const first = JSON.parse(await readFile(join(a.binding, "index.json"), "utf8")) as {
      rows: Array<{ localPath: string; path: string }>;
    };
    expect(first.rows[0]!.localPath).toBe("Cafe\u0301.md");
    expect(first.rows[0]!.path).toBe("Caf\u00e9.md");
    const again = await a.sync.run();
    expect(again.uploaded).toBe(0);
    const second = JSON.parse(await readFile(join(a.binding, "index.json"), "utf8")) as {
      rows: Array<{ localPath: string }>;
    };
    expect(second.rows[0]!.localPath).toBe("Cafe\u0301.md");
  });

  it("§1.7 Plan.md vs plan.md: the logged remote keeps its path, the local bytes become the copy", async () => {
    const a = await h.device("A", { "Plan.md": "remote\n" });
    const b = await h.device("B", { "plan.md": "local\n" });
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("remote\n");
    expect(await text(join(b.root, "plan.md"))).toBeNull();
    const bCopy = (await tree(b.root)).find((path) => path.includes("Gumply sync conflict") && path.endsWith(".md"))!;
    expect(await readFile(join(b.root, bCopy), "utf8")).toBe("local\n");
    await a.sync.run();
    expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe("remote\n");
    expect(await readFile(join(a.root, bCopy), "utf8")).toBe("local\n");
  });

  it("§1.7 an exact-path remote Plan.md vs a new local Plan.md keeps the remote and copies the local", async () => {
    const a = await h.device("A", { "Plan.md": "remote\n" });
    const b = await h.device("B", { "Plan.md": "local new\n" });
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("remote\n");
    const copy = (await tree(b.root)).find((path) => path.includes("Gumply sync conflict") && path.endsWith(".md"))!;
    expect(await readFile(join(b.root, copy), "utf8")).toBe("local new\n");
    await a.sync.run();
    expect(await readFile(join(a.root, "Plan.md"), "utf8")).toBe("remote\n");
    expect(await readFile(join(a.root, copy), "utf8")).toBe("local new\n");
  });

  it("§1.7 aux.md ends as a conflict copy and is not overwritten", async () => {
    const a = await h.device("A", { "aux.md": "remote\n" });
    await a.sync.run();
    expect((await tree(a.root)).some((path) => path.includes("aux (Gumply sync conflict"))).toBe(true);
    expect(await text(join(a.root, "aux.md"))).toBeNull();
  });

  it("§1.1 a merge keeps the overwritten local bytes as before-sync History", async () => {
    const base = page(["one", "two", "three", "four", "five"]);
    const a = await h.device("A", { "Plan.md": base });
    const b = await h.device("B", { "Plan.md": base });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), page(["ONE", "two", "three", "four", "five"]));
    await writeFile(join(b.root, "Plan.md"), page(["one", "two", "THREE", "four", "five"]));
    await a.sync.run();
    await b.sync.run();
    const { entries } = await readHistory(historyDir(b.root, "Plan"));
    expect(entries.some((entry) => entry.reason === "before-sync")).toBe(true);
    expect(entries.some((entry) => entry.reason === "merge")).toBe(true);
  });

  it("§1.2 a frontmatter change the merge cannot model is never dropped", async () => {
    const base = "---\na: 1\n---\nbody\n";
    const a = await h.device("A", { "Plan.md": base });
    const b = await h.device("B", { "Plan.md": base });
    await a.sync.run();
    await b.sync.run();
    await writeFile(join(a.root, "Plan.md"), "---\na: 1\nb: 2\n---\nbody\n");
    await writeFile(join(b.root, "Plan.md"), "---\na: 1\nc: 3\n---\nbody\n");
    await a.sync.run();
    await b.sync.run();
    const copies = (await tree(b.root)).filter((path) => path.endsWith(".md"));
    const texts = await Promise.all(copies.map((path) => readFile(join(b.root, path), "utf8")));
    expect(texts.join("\n")).toContain("b: 2");
    expect(texts.join("\n")).toContain("c: 3");
  });

  it("§1.3 a local Trash delete uploads as a move", async () => {
    const a = await h.device("A", { "Plan.md": "x\n" });
    const b = await h.device("B", { "Plan.md": "x\n" });
    await a.sync.run();
    await b.sync.run();
    await a.store.remove("Plan", { source: "sidebar" });
    await a.sync.run();
    await b.sync.run();
    expect((await tree(b.root)).some((path) => path.startsWith(".trash/") && path.endsWith("Plan.md"))).toBe(true);
  });

  it("§1.3 L = none restores a remote edit", async () => {
    const a = await h.device("A", { "Plan.md": "base\n" });
    const b = await h.device("B", { "Plan.md": "base\n" });
    await a.sync.run();
    await b.sync.run();
    await unlink(join(b.root, "Plan.md"));
    await writeFile(join(a.root, "Plan.md"), "remote edit\n");
    await a.sync.run();
    await b.sync.run();
    expect(await readFile(join(b.root, "Plan.md"), "utf8")).toBe("remote edit\n");
  });

  it("§1.3 a permanent remove deletes the other device's file", async () => {
    const a = await h.device("A", { "Plan.md": "x\n" });
    const b = await h.device("B", { "Plan.md": "x\n" });
    await a.sync.run();
    await b.sync.run();
    await a.store.remove("Plan", { source: "sidebar" });
    await a.sync.run();
    await b.sync.run();
    await a.store.emptyTrash();
    await a.sync.run();
    await b.sync.run();
    expect(await text(join(b.root, "Plan.md"))).toBeNull();
    expect((await tree(b.root)).some((path) => path.startsWith(".trash/") && path.endsWith("Plan.md"))).toBe(false);
  });

  it("§1.3 delete vs rename-only goes to Trash under the original path", async () => {
    const a = await h.device("A", { "Plan.md": "x\n" });
    const b = await h.device("B", { "Plan.md": "x\n" });
    await a.sync.run();
    await b.sync.run();
    await rename(join(b.root, "Plan.md"), join(b.root, "Other.md"));
    await unlink(join(a.root, "Plan.md"));
    await a.sync.run();
    await b.sync.run();
    expect(await text(join(b.root, "Other.md"))).toBeNull();
    expect((await tree(b.root)).some((path) => path.includes(".trash/") && path.endsWith("Plan.md"))).toBe(true);
  });

  it("§1.4 a store rename with 300 link rewrites does not trip the brake", { timeout: 30_000 }, async () => {
    const files: Record<string, string> = { "Target.md": "target\n" };
    for (let index = 0; index < 300; index += 1) files[`p${index}.md`] = "[[Target]]\n";
    const a = await h.device("A", files);
    await a.sync.run();
    await a.store.update("Target", { title: "Renamed" });
    expect(await readFile(join(a.root, "p0.md"), "utf8")).toContain("[[Renamed]]");
    const outcome = await a.sync.run();
    expect(outcome.paused).toBe(false);
  });

  it("§1.4 an emptied local folder does not upload deletes", { timeout: 30_000 }, async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 60; index += 1) files[`Folder/p${index}.md`] = `p${index}\n`;
    const a = await h.device("A", files);
    await a.sync.run();
    const { rm } = await import("node:fs/promises");
    const headBefore = (await h.db.query<{ head: string }>("select head_seq::text as head from vaults limit 1")).rows[0]!.head;
    await rm(join(a.root, "Folder"), { recursive: true });
    const outcome = await a.sync.run();
    expect(outcome.paused || outcome.pending).toBeTruthy();
    expect((await h.db.query<{ head: string }>("select head_seq::text as head from vaults limit 1")).rows[0]!.head).toBe(headBefore);
  });

  it("§1.4 a script moving 60 files trips the brake", { timeout: 30_000 }, async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 60; index += 1) files[`p${index}.md`] = `p${index}\n`;
    const a = await h.device("A", files);
    await a.sync.run();
    for (let index = 0; index < 60; index += 1) {
      await rename(join(a.root, `p${index}.md`), join(a.root, `moved-${index}.md`));
    }
    const outcome = await a.sync.run();
    expect(outcome.paused || outcome.pending).toBeTruthy();
  });

  it("§1.4 sixty outside deletes trip the brake", { timeout: 30_000 }, async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 60; index += 1) files[`p${index}.md`] = `p${index}\n`;
    const a = await h.device("A", files);
    await a.sync.run();
    for (let index = 0; index < 60; index += 1) await unlink(join(a.root, `p${index}.md`));
    const outcome = await a.sync.run();
    expect(outcome.paused || outcome.pending).toBeTruthy();
  });

  it("§1.4 a local rename plus 60 incoming deletes trips the brake", { timeout: 30_000 }, async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 60; index += 1) files[`p${index}.md`] = `p${index}\n`;
    const a = await h.device("A", files);
    const b = await h.device("B", files);
    await a.sync.run();
    await b.sync.run();
    await rename(join(b.root, "p0.md"), join(b.root, "renamed.md"));
    for (let index = 0; index < 60; index += 1) await unlink(join(a.root, `p${index}.md`));
    const deleting = await a.sync.run();
    if (deleting.paused || deleting.pending) await a.sync.continuePending();
    const outcome = await b.sync.run();
    expect(outcome.paused || outcome.pending).toBeTruthy();
  });

  it("§1.4 Gumply moving 60 never-written pages does not trip the brake", { timeout: 30_000 }, async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 60; index += 1) files[`n${index}.md`] = `n${index}\n`;
    const a = await h.device("A", files);
    await a.sync.run();
    for (let index = 0; index < 60; index += 1) {
      await a.store.update(`n${index}`, { title: `m${index}`, writer: "test" });
    }
    const outcome = await a.sync.run();
    expect(outcome.paused).toBe(false);
  });

  it("§1.8 a synced vault contains only user files, .trash/ and synced .gumply files", async () => {
    const a = await h.device("A", { "Plan.md": "one\n" });
    await a.sync.run();
    const files = await tree(a.root);
    expect(files.filter((path) => /index\.json|outbox|state\.json|sync/.test(path))).toEqual([]);
    expect(files).toContain("Plan.md");
  });
});
