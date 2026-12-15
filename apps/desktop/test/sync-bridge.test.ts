import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isTrustedSyncSender, LIVE_CLOSE_MAX_SV, syncBadCommandLog, syncCommandFailureLog, validateSyncCommand } from "../src/sync-bridge-core.js";
import { MAX_STATE_VECTOR_CHARS } from "@gumply/sync-engine/live/live-stamp";
import { createC3Handlers } from "../src/sync/bridge-handlers.js";

describe("sync bridge command allowlist", () => {
  it("accepts the link commands and normalises the code", () => {
    expect(validateSyncCommand("link.start", undefined)).toEqual({ command: "link.start", args: {} });
    expect(validateSyncCommand("link.approve", {})).toEqual({ command: "link.approve", args: {} });
    expect(validateSyncCommand("link.reject", {})).toEqual({ command: "link.reject", args: {} });
    expect(validateSyncCommand("link.cancel", {})).toEqual({ command: "link.cancel", args: {} });
    expect(validateSyncCommand("link.typeCode", { code: "123 456" })).toEqual({
      command: "link.typeCode",
      args: { code: "123456" },
    });
    for (const name of ["sync.state", "sync.signIn", "sync.signOut", "sync.setup", "sync.listDevices", "sync.ensureDevice", "sync.vault.list", "sync.vault.turnOff", "sync.brake.review", "sync.brake.continue", "sync.brake.stop", "sync.resume"] as const) {
      expect(validateSyncCommand(name, undefined)).toEqual({ command: name, args: {} });
    }
    expect(validateSyncCommand("sync.confirmWords", { words: [" abandon ", "ability"] })).toEqual({
      command: "sync.confirmWords",
      args: { words: ["abandon", "ability"] },
    });
    expect(validateSyncCommand("sync.vault.detect", { root: "/vault" })).toEqual({ command: "sync.vault.detect", args: { root: "/vault" } });
    expect(validateSyncCommand("sync.vault.turnOn", { root: "/vault", confirmNotSynced: true })).toEqual({ command: "sync.vault.turnOn", args: { root: "/vault", confirmNotSynced: true } });
    const vaultId = "22222222-2222-4222-8222-222222222222";
    expect(validateSyncCommand("sync.vault.previewLink", { root: "/vault", vaultId })).toEqual({ command: "sync.vault.previewLink", args: { root: "/vault", vaultId } });
    expect(validateSyncCommand("sync.vault.confirmLink", { previewId: "abc_DEF-123" })).toEqual({ command: "sync.vault.confirmLink", args: { previewId: "abc_DEF-123" } });
    expect(validateSyncCommand("sync.vault.rename", { name: "Work" })).toEqual({ command: "sync.vault.rename", args: { name: "Work" } });
    expect(validateSyncCommand("sync.heldBack.answer", { upload: false, files: ["My diary.md"] })).toEqual({ command: "sync.heldBack.answer", args: { upload: false, files: ["My diary.md"] } });
    const deviceId = "11111111-1111-4111-8111-111111111111";
    expect(validateSyncCommand("sync.revokeDevice", { deviceId })).toEqual({
      command: "sync.revokeDevice",
      args: { deviceId },
    });
  });

  it("rejects unknown commands, extra arguments and malformed codes", () => {
    expect(() => validateSyncCommand("link.anything", {})).toThrow();
    expect(() => validateSyncCommand("evil", {})).toThrow();
    expect(() => validateSyncCommand("link.start", { key: "x" })).toThrow();
    expect(() => validateSyncCommand("link.typeCode", { code: "12345" })).toThrow();
    expect(() => validateSyncCommand("link.typeCode", { code: "abcdef" })).toThrow();
    expect(() => validateSyncCommand("link.typeCode", { code: "123456", extra: 1 })).toThrow();
    expect(() => validateSyncCommand(42, {})).toThrow();
    expect(() => validateSyncCommand("sync.confirmWords", { words: ["one"] })).toThrow();
    expect(() => validateSyncCommand("sync.confirmWords", { words: ["one", 2] })).toThrow();
    expect(() => validateSyncCommand("sync.confirmWords", { words: ["a", "b"], extra: 1 })).toThrow();
    expect(() => validateSyncCommand("sync.revokeDevice", { deviceId: "../x" })).toThrow();
    expect(() => validateSyncCommand("sync.revokeDevice", {})).toThrow();
    expect(() => validateSyncCommand("sync.listDevices", { x: 1 })).toThrow();
    expect(() => validateSyncCommand("sync.vault.detect", {})).toThrow();
    for (const args of [{}, { upload: true }, { upload: "yes", files: [] }, { upload: true, files: [""] }, { upload: true, files: ["a"], root: "/v" }]) expect(() => validateSyncCommand("sync.heldBack.answer", args)).toThrow();
    for (const args of [{}, { name: " " }, { name: 1 }, { name: "a".repeat(201) }, { name: "a", root: "/v" }]) expect(() => validateSyncCommand("sync.vault.rename", args)).toThrow();
    expect(() => validateSyncCommand("sync.vault.previewLink", { root: "/v", vaultId: "nope" })).toThrow();
    expect(() => validateSyncCommand("sync.vault.confirmLink", { previewId: "../x" })).toThrow();
  });

  it("#4zy8whbt: sync.recover takes the typed recovery key as it is, and a refusal never repeats it", () => {
    const phrase = " Abandon ability able about above absent absorb abstract absurd abuse access accident ";
    expect(validateSyncCommand("sync.recover", { phrase })).toEqual({ command: "sync.recover", args: { phrase } });
    for (const args of [{}, { phrase: "" }, { phrase: "  \n " }, { phrase: 12 }, { phrase: ["a"] }, { phrase: "a".repeat(1025) }, { phrase: "secret words", words: ["x"] }]) {
      let refusal: unknown = null;
      try {
        validateSyncCommand("sync.recover", args);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toMatchObject({ error: "bad_arguments" });
      expect(JSON.stringify(refusal) + String((refusal as Error).message)).not.toContain("secret");
    }
    expect(syncCommandFailureLog("sync.recover", Object.assign(new Error("recovery_mismatch"), { code: "recovery_mismatch", status: 400 }))).toBe("sync_command_failed:sync.recover:recovery_mismatch:400");
  });

  it("#4zy8whbt: new recovery key commands take only what they need", async () => {
    expect(validateSyncCommand("sync.recovery.new", undefined)).toEqual({ command: "sync.recovery.new", args: {} });
    expect(validateSyncCommand("sync.recovery.cancel", {})).toEqual({ command: "sync.recovery.cancel", args: {} });
    expect(validateSyncCommand("sync.recovery.confirm", { words: [" abandon", "ability "] })).toEqual({ command: "sync.recovery.confirm", args: { words: ["abandon", "ability"] } });
    for (const args of [{}, { words: ["one"] }, { words: ["a", ""] }, { words: ["a", "b"], phrase: "x" }]) expect(() => validateSyncCommand("sync.recovery.confirm", args)).toThrow();
    expect(() => validateSyncCommand("sync.recovery.new", { words: ["a"] })).toThrow();
    const calls: unknown[] = [];
    const published: unknown[] = [];
    const handlers = createC3Handlers({
      setup: {
        newRecovery: async () => { calls.push("new"); return { words: ["w"], confirmIndices: [1, 2] }; },
        confirmNewRecovery: async (words: string[]) => { calls.push(words); return { phase: "ready", accountId: "a" }; },
        cancelNewRecovery: () => { calls.push("cancel"); },
      } as never,
      publish: (state) => published.push(state),
    });
    // The new words go back to the screen only; nothing is published until they are checked.
    await expect(handlers["sync.recovery.new"]!({})).resolves.toEqual({ words: ["w"], confirmIndices: [1, 2] });
    expect(published).toEqual([]);
    await handlers["sync.recovery.confirm"]!({ words: ["x", "y"] });
    await handlers["sync.recovery.cancel"]!({});
    expect(calls).toEqual(["new", ["x", "y"], "cancel"]);
    expect(published).toEqual([{ phase: "ready", accountId: "a" }]);
  });

  it("#4zy8whbt: sync.recover hands the words to setup, then publishes and starts sync once ready", async () => {
    const given: unknown[] = [];
    const published: unknown[] = [];
    let started = 0;
    const handlers = (phase: string) => createC3Handlers({
      setup: { recoverWithWords: async (input: unknown) => { given.push(input); return { phase, accountId: "account-a" }; } } as never,
      publish: (state) => published.push(state),
      ensureHost: () => { started += 1; },
    });
    await expect(handlers("ready")["sync.recover"]!({ phrase: "twelve words" })).resolves.toEqual({ phase: "ready", accountId: "account-a" });
    await handlers("needs-recovery")["sync.recover"]!({ phrase: "more words" });
    expect(given).toEqual(["twelve words", "more words"]);
    expect(published).toEqual([{ phase: "ready", accountId: "account-a" }, { phase: "needs-recovery", accountId: "account-a" }]);
    expect(started).toBe(1);
  });
});

describe("U8: sync.state carries the open vault id", () => {
  const state = { phase: "ready", accountId: "account-a" };
  const setup = { state: async () => state } as never;
  it("includes the bound vault, and omits it without one", async () => {
    const withBinding = createC3Handlers({
      setup,
      publish: () => undefined,
      host: () => ({ bindingFor: async () => ({ vaultId: "vault-1" }) }) as never,
      currentRoot: () => "/vault",
    });
    expect(await withBinding["sync.state"]!({})).toEqual({ ...state, vaultId: "vault-1" });
    const without = createC3Handlers({ setup, publish: () => undefined, host: () => ({ bindingFor: async () => undefined }) as never, currentRoot: () => "/vault" });
    expect(await without["sync.state"]!({})).toEqual(state);
  });

  it("carries the account's email when it is known, also while the sign-in is renewed", async () => {
    const read = (account: object, emailOf: (accountId: string) => Promise<string | undefined>) =>
      createC3Handlers({ setup: { state: async () => account } as never, publish: () => undefined, currentRoot: () => null, emailOf })["sync.state"]!({});
    expect(await read({ phase: "renew", accountId: "account-a" }, async (id) => `${id}@example.test`)).toEqual({ phase: "renew", accountId: "account-a", email: "account-a@example.test" });
    expect(await read(state, async () => undefined)).toEqual(state);
    expect(await read(state, async () => { throw new Error("disk"); })).toEqual(state);
    expect(await read({ phase: "signed-out" }, async () => "a@example.test")).toEqual({ phase: "signed-out" });
  });

  it("still reports the linked vault when auth fails before the host exists", async () => {
    const signedOut = { phase: "renew" as const, accountId: "account-a" };
    const handlers = createC3Handlers({
      setup: { state: async () => signedOut } as never,
      publish: () => undefined,
      host: () => null,
      currentRoot: () => "/vault",
      bindingAtPath: async (root) => (root === "/vault" ? { vaultId: "vault-disk", role: "owner" } : undefined),
    });
    expect(await handlers["sync.state"]!({})).toEqual({ ...signedOut, vaultId: "vault-disk", role: "owner", state: "offline" });
  });

  it("carries the host's state, role and notSynced for the bound vault", async () => {
    const withState = createC3Handlers({
      setup,
      publish: () => undefined,
      host: () => ({
        bindingFor: async () => ({ vaultId: "vault-1" }),
        state: () => ({ state: "removed", error: "removed", role: "read", notSynced: ["Plan.md"] }),
      }) as never,
      currentRoot: () => "/vault",
    });
    expect(await withState["sync.state"]!({})).toEqual({
      ...state,
      vaultId: "vault-1",
      state: "removed",
      role: "read",
      notSynced: ["Plan.md"],
    });
  });

  it("says that the folder was replaced, also offline, unless access is lost (#abdpia7m)", async () => {
    const replaced = { vaultId: "vault-1", folderReplaced: true };
    const said = async (binding: object, hostState: object | undefined, fallback?: object) => {
      const handlers = createC3Handlers({
        setup,
        publish: () => undefined,
        host: () => (fallback ? null : { bindingFor: async () => binding, state: () => hostState }) as never,
        currentRoot: () => "/vault",
        bindingAtPath: async () => fallback as never,
      });
      return handlers["sync.state"]!({});
    };
    const expected = { ...state, vaultId: "vault-1", state: "error", error: "folder_replaced" };
    expect(await said(replaced, { state: "offline", error: "offline" })).toEqual(expected);
    expect(await said({ vaultId: "vault-1" }, { state: "error", error: "folder_replaced" })).toEqual(expected);
    expect(await said({}, undefined, replaced)).toEqual(expected);
    expect(await said(replaced, { state: "removed", error: "removed" })).toMatchObject({ state: "removed" });
  });

  it("gives the open synced vault's name, also offline, but not another folder's (#3ptkbr8z)", async () => {
    const root = await mkdtemp(join(tmpdir(), "gumply-state-name-"));
    try {
      const name = async (binding: object | undefined, hostState?: object, fallback?: object) => {
        const handlers = createC3Handlers({
          setup,
          publish: () => undefined,
          host: () => (fallback ? null : { bindingFor: async () => binding, state: () => hostState }) as never,
          currentRoot: () => root,
          bindingAtPath: async () => fallback as never,
        });
        return ((await handlers["sync.state"]!({})) as { vaultName?: string }).vaultName;
      };
      const bound = { vaultId: "vault-1" };
      expect(await name(bound)).toBeUndefined();
      await mkdir(join(root, ".gumply"));
      await writeFile(join(root, ".gumply", "vault.json"), JSON.stringify({ v: 1, name: "Home notes" }));
      expect(await name(bound, { state: "offline" })).toBe("Home notes");
      expect(await name(undefined, undefined, bound)).toBe("Home notes");
      expect(await name({ ...bound, folderReplaced: true })).toBeUndefined();
      for (const lost of ["removed", "left"]) expect(await name({ ...bound, folderReplaced: true }, { state: lost, error: lost })).toBeUndefined();
      expect(await name(bound, { state: "error", error: "folder_replaced" })).toBeUndefined();
      expect(await name(undefined)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("renames the open vault, and only a synced one (#qbasczih)", async () => {
    const renames: unknown[] = [];
    const rename = (binding: object | undefined) => createC3Handlers({
      setup,
      publish: () => undefined,
      host: () => ({ bindingFor: async () => binding, renameVault: async (...args: unknown[]) => { renames.push(args); } }) as never,
      currentRoot: () => "/vault",
    })["sync.vault.rename"]!({ name: "Work" });
    expect(await rename({ vaultId: "vault-1" })).toEqual({ ok: true });
    expect(renames).toEqual([[{ vaultId: "vault-1" }, "Work"]]);
    await expect(rename(undefined)).rejects.toMatchObject({ code: "not_ready" });
  });

  it("omits it when no vault is open or bindingFor rejects", async () => {
    const noRoot = createC3Handlers({ setup, publish: () => undefined, host: () => ({ bindingFor: async () => ({ vaultId: "v" }) }) as never, currentRoot: () => null });
    expect(await noRoot["sync.state"]!({})).toEqual(state);
    const rejecting = createC3Handlers({
      setup,
      publish: () => undefined,
      host: () => ({ bindingFor: async () => { throw new Error("gone"); } }) as never,
      currentRoot: () => "/vault",
    });
    expect(await rejecting["sync.state"]!({})).toEqual(state);
  });
});

describe("C3 handlers resolve the host per call", () => {
  it("works when the host appears after the handlers are built", async () => {
    let host: any = null;
    const calls: string[] = [];
    const handlers = createC3Handlers({
      setup: {} as never,
      publish: () => undefined,
      host: () => host,
      currentRoot: () => "/vault",
    });
    host = {
      bindingFor: async (root: string) => ({ localFolder: root, vaultId: "v", accountId: "a", bindingId: "b" }),
      state: () => ({ vaultId: "v", state: "idle" }),
      stop: async () => { calls.push("stop"); },
    };
    expect(await handlers["sync.brake.review"]!({})).toEqual({ vaultId: "v", state: "idle" });
    expect(await handlers["sync.brake.stop"]!({})).toEqual({ ok: true });
    expect(calls).toEqual(["stop"]);
  });

  it("detect refuses a path that is not the open vault", async () => {
    const handlers = createC3Handlers({ setup: {} as never, publish: () => undefined, host: () => ({ detect: async () => ({ kind: "none" }) }) as never, currentRoot: () => "/open" });
    await expect(handlers["sync.vault.detect"]!({ root: "/other" })).rejects.toMatchObject({ code: "vault_not_open" });
    await expect(handlers["sync.vault.detect"]!({ root: "/open" })).resolves.toEqual({ kind: "none" });
  });

  it("turnOn restarts the open-vault trigger", async () => {
    let opened = 0;
    const host = { turnOnFolder: async () => ({ binding: { vaultId: "v" } }) };
    const handlers = createC3Handlers({ setup: {} as never, publish: () => undefined, host: () => host as never, currentRoot: () => "/vault", onVaultOpened: () => { opened += 1; } });
    await handlers["sync.vault.turnOn"]!({ root: "/vault" });
    expect(opened).toBe(1);
  });

  it("creates the host when setup reaches ready mid-session", async () => {
    let ensured = 0;
    const handlers = createC3Handlers({
      setup: { signIn: async () => ({ phase: "ready" }) } as never,
      publish: () => undefined,
      ensureHost: () => { ensured += 1; },
    });
    await handlers["sync.signIn"]!({});
    expect(ensured).toBe(1);
  });

  it("sign-out clears a pending preview", async () => {
    let runs = 0;
    const host = { previewLinkFolder: async () => ({ summary: "1 file", execute: async () => { runs += 1; } }) };
    const handlers = createC3Handlers({ setup: { signOut: async () => ({ phase: "signed-out" }) } as never, publish: () => undefined, host: () => host as never, currentRoot: () => "/vault" });
    const preview = await handlers["sync.vault.previewLink"]!({ root: "/vault", vaultId: "22222222-2222-4222-8222-222222222222" }) as { previewId: string };
    await handlers["sync.signOut"]!({});
    await expect(handlers["sync.vault.confirmLink"]!({ previewId: preview.previewId })).rejects.toMatchObject({ code: "preview_expired" });
    expect(runs).toBe(0);
  });

  it("confirmLink refuses a preview after the vault switched", async () => {
    let root = "/a";
    let runs = 0;
    const host = { previewLinkFolder: async () => ({ summary: "1 file", execute: async () => { runs += 1; } }) };
    const handlers = createC3Handlers({ setup: {} as never, publish: () => undefined, host: () => host as never, currentRoot: () => root });
    const preview = await handlers["sync.vault.previewLink"]!({ root: "/a", vaultId: "22222222-2222-4222-8222-222222222222" }) as { previewId: string };
    root = "/b";
    await expect(handlers["sync.vault.confirmLink"]!({ previewId: preview.previewId })).rejects.toMatchObject({ code: "preview_expired" });
    expect(runs).toBe(0);
  });

  it("confirmLink executes a preview exactly once", async () => {
    let runs = 0;
    let opened = 0;
    const host = {
      previewLinkFolder: async () => ({ summary: "1 file", execute: async () => { runs += 1; } }),
      bindingFor: async () => ({ localFolder: "/vault", vaultId: "v", accountId: "a", bindingId: "b" }),
      open: () => undefined,
    };
    const handlers = createC3Handlers({ setup: {} as never, publish: () => undefined, host: () => host as never, currentRoot: () => "/vault", onVaultOpened: () => { opened += 1; } });
    const preview = await handlers["sync.vault.previewLink"]!({ root: "/vault", vaultId: "22222222-2222-4222-8222-222222222222" }) as { previewId: string; summary: string };
    expect(preview.summary).toBe("1 file");
    await handlers["sync.vault.confirmLink"]!({ previewId: preview.previewId });
    expect(runs).toBe(1);
    expect(opened).toBe(1);
    await expect(handlers["sync.vault.confirmLink"]!({ previewId: preview.previewId })).rejects.toMatchObject({ code: "preview_expired" });
  });
});

describe("sync bridge sender check", () => {
  const main = { url: "http://127.0.0.1:4321/#/page" };
  it("accepts only the main frame at the app origin", () => {
    expect(isTrustedSyncSender({ senderFrame: main, mainFrame: main, allowedOrigin: "http://127.0.0.1:4321" })).toBe(true);
  });

  it("refuses a child frame, another origin, or a missing frame", () => {
    const child = { url: main.url };
    expect(isTrustedSyncSender({ senderFrame: child, mainFrame: main, allowedOrigin: "http://127.0.0.1:4321" })).toBe(false);
    expect(isTrustedSyncSender({ senderFrame: { url: "https://evil.example/" }, mainFrame: main, allowedOrigin: "http://127.0.0.1:4321" })).toBe(false);
    expect(isTrustedSyncSender({ senderFrame: null, mainFrame: main, allowedOrigin: "http://127.0.0.1:4321" })).toBe(false);
    expect(isTrustedSyncSender({ senderFrame: main, mainFrame: main, allowedOrigin: null })).toBe(false);
  });
});

describe("#tcue7arx shared vault commands", () => {
  const inviteId = "22222222-2222-4222-8222-222222222222";

  it("take an invitation, never a folder from the window", () => {
    for (const command of ["sync.shared.folder", "sync.shared.choose"]) {
      expect(validateSyncCommand(command, { inviteId })).toEqual({ command, args: { inviteId } });
      expect(() => validateSyncCommand(command, { inviteId, folder: "/etc" })).toThrow();
      expect(() => validateSyncCommand(command, { inviteId: "x" })).toThrow();
    }
    expect(validateSyncCommand("sync.shared.resume", undefined)).toEqual({ command: "sync.shared.resume", args: {} });
    expect(() => validateSyncCommand("sync.shared.resume", { root: "/vault" })).toThrow();
    const qr = `gumply-member:v1:${"A".repeat(43)}`;
    expect(() => validateSyncCommand("sync.invites.accept", { inviteId, codeConfirmed: true, qr, root: "/vault" })).toThrow();
  });

  it("downloading or opening a synced vault names the vault, never a folder (#e38iyzkh)", () => {
    for (const command of ["sync.vault.place", "sync.vault.choosePlace", "sync.vault.download", "sync.vault.openLocal"]) {
      expect(validateSyncCommand(command, { vaultId: inviteId })).toEqual({ command, args: { vaultId: inviteId } });
      for (const key of ["root", "folder", "path"]) expect(() => validateSyncCommand(command, { vaultId: inviteId, [key]: "/vault" })).toThrow();
      expect(() => validateSyncCommand(command, { vaultId: "x" })).toThrow();
      expect(() => validateSyncCommand(command, undefined)).toThrow();
    }
  });

  it("accept refuses instead of accepting without a new vault to open", async () => {
    let accepted = false;
    const share = { list: async () => [{ id: inviteId }], accept: async () => { accepted = true; } };
    const handlers = createC3Handlers({ setup: {} as never, publish: () => undefined, share: async () => share as never });
    await expect(handlers["sync.invites.accept"]!({ inviteId, codeConfirmed: true, qr: "q" })).rejects.toMatchObject({ code: "not_ready" });
    expect(accepted).toBe(false);
  });
});

describe("L-W1 live bridge commands", () => {
  it("validates the live commands and rejects bad arguments", () => {
    expect(validateSyncCommand("sync.live.open", { path: "Note.md" })).toEqual({
      command: "sync.live.open",
      args: { path: "Note.md" },
    });
    expect(validateSyncCommand("sync.live.update", { path: "N.md", bytes: "AAAA" })).toEqual({
      command: "sync.live.update",
      args: { path: "N.md", bytes: "AAAA" },
    });
    expect(validateSyncCommand("sync.live.awareness", { path: "N.md", bytes: "BBBB" })).toEqual({
      command: "sync.live.awareness",
      args: { path: "N.md", bytes: "BBBB" },
    });
    expect(validateSyncCommand("sync.live.close", { path: "N.md" })).toEqual({ command: "sync.live.close", args: { path: "N.md" } });
    expect(validateSyncCommand("sync.live.end", { path: "N.md" })).toEqual({ command: "sync.live.end", args: { path: "N.md" } });

    expect(() => validateSyncCommand("sync.live.open", { path: "" })).toThrow();
    // Extra keys are ignored; main is authoritative for fileId/readOnly.
    expect(validateSyncCommand("sync.live.open", { path: "N.md", fileId: "f", readOnly: true })).toEqual({
      command: "sync.live.open",
      args: { path: "N.md" },
    });
    expect(() => validateSyncCommand("sync.live.update", { path: "N.md" })).toThrow();
    expect(() => validateSyncCommand("sync.live.awareness", { path: "N.md", bytes: 1 })).toThrow();
    expect(() => validateSyncCommand("sync.live.close", {})).toThrow();
    // #2cfkvgw7: closing, the editor's report of its room doc (its shape only; the engine reads it).
    const left = { v: 1, sv: "AA==", hash: "a".repeat(64) };
    expect(validateSyncCommand("sync.live.close", { path: "N.md", left })).toEqual({ command: "sync.live.close", args: { path: "N.md", left } });
    const longest = { ...left, sv: "A".repeat(LIVE_CLOSE_MAX_SV) };
    expect(validateSyncCommand("sync.live.close", { path: "N.md", left: longest }).args).toEqual({ path: "N.md", left: longest });
    expect(LIVE_CLOSE_MAX_SV).toBe(MAX_STATE_VECTOR_CHARS);
    // One that isn't that is dropped, and the page is still closed.
    const closeOnly = { command: "sync.live.close", args: { path: "N.md" } };
    for (const bad of [
      "x",
      { ...left, v: 2 },
      { ...left, hash: "A".repeat(64) },
      { ...left, hash: "a".repeat(63) },
      { ...left, sv: 5 },
      { ...left, sv: "not base64!" },
      { ...left, sv: "A".repeat(LIVE_CLOSE_MAX_SV + 1) },
    ]) {
      expect(validateSyncCommand("sync.live.close", { path: "N.md", left: bad })).toEqual(closeOnly);
    }
    // `end` takes none.
    expect(validateSyncCommand("sync.live.end", { path: "N.md", left })).toEqual({ command: "sync.live.end", args: { path: "N.md" } });
    expect(() => validateSyncCommand("sync.live.end", { path: "" })).toThrow();
  });

  it("dispatches to the live bridge", async () => {
    const calls: string[] = [];
    const live = {
      vaultId: "v",
      open: async (input: { path: string; fileId: string; readOnly: boolean }) => {
        calls.push(`open:${input.path}:${input.fileId}:${input.readOnly}`);
        return { sessionId: "s", role: "bind" as const };
      },
      update: (path: string, update: string) => calls.push(`update:${path}:${update}`),
      awareness: (path: string, awareness: string) => calls.push(`awareness:${path}:${awareness}`),
      close: (path: string, left?: { hash: string }) => calls.push(`close:${path}${left ? `:${left.hash.slice(0, 4)}` : ""}`),
      outsideWrite: async () => undefined,
      end: async (path: string) => {
        calls.push(`end:${path}`);
      },
      closeAll: async () => undefined,
      moved: () => [],
    };
    const handlers = createC3Handlers({
      setup: { state: async () => ({}) } as never,
      publish: () => undefined,
      live: () => live,
      host: () => ({ bindingFor: async () => ({ vaultId: "v" }) }) as never,
      currentRoot: () => "/vault",
      liveFileId: async () => "f",
      liveReadOnly: () => false,
      liveEnabled: () => true,
    });
    await handlers["sync.live.open"]!({ path: "N.md" });
    await handlers["sync.live.update"]!({ path: "N.md", bytes: "u" });
    await handlers["sync.live.awareness"]!({ path: "N.md", bytes: "a" });
    handlers["sync.live.close"]!({ path: "N.md" });
    handlers["sync.live.close"]!({ path: "N.md", left: { v: 1, sv: "AA==", hash: "a".repeat(64) } });
    await handlers["sync.live.end"]!({ path: "N.md" });
    expect(calls).toEqual(["open:N.md:f:false", "update:N.md:u", "awareness:N.md:a", "close:N.md", "close:N.md:aaaa", "end:N.md"]);
  });

  it("#itkqkghg: a page opened while the vault's live bridge is being set up waits for it", async () => {
    const opened: string[] = [];
    const live = {
      vaultId: "v",
      open: async (input: { path: string }) => {
        opened.push(input.path);
        return { sessionId: "s", role: "seed" as const };
      },
      update: () => undefined,
      awareness: () => undefined,
      close: () => undefined,
      outsideWrite: async () => undefined,
      end: async () => undefined,
      closeAll: async () => undefined,
      moved: () => [],
    };
    let ready: (bridge: typeof live | null) => void = () => undefined;
    const bridgeReady = new Promise<typeof live | null>((resolve) => { ready = resolve; });
    const handlers = createC3Handlers({
      setup: { state: async () => ({}) } as never,
      publish: () => undefined,
      live: () => null,
      liveReady: () => bridgeReady,
      host: () => ({ bindingFor: async () => ({ vaultId: "v" }) }) as never,
      currentRoot: () => "/vault",
      liveFileId: async () => "f",
      liveReadOnly: () => false,
      liveEnabled: () => true,
    });
    const opening = handlers["sync.live.open"]!({ path: "N.md" });
    await Promise.resolve();
    expect(opened).toEqual([]);
    ready(live);
    await expect(opening).resolves.toEqual({ sessionId: "s", role: "seed" });
    expect(opened).toEqual(["N.md"]);
  });

  it("#n44wbb6y: a live code from the page reaches main's log; anything but a code is refused", async () => {
    for (const code of ["live_wait_gave_up:open=done:joined=1", "live_open_failed:vault_not_found", "live_typed_unmerged", "live_open_failed:e2big_409"]) {
      expect(validateSyncCommand("sync.live.log", { code })).toEqual({ command: "sync.live.log", args: { code } });
    }
    for (const code of ["", "live_open_failed:Some note text", "live_x:/home/me/notes/Secret.md", "sync_x", "live_x:a b", `live_${"x".repeat(120)}`, 1, ["live_x"]]) {
      expect(() => validateSyncCommand("sync.live.log", { code })).toThrow();
    }
    expect(() => validateSyncCommand("sync.live.log", { code: "live_x", path: "N.md" })).toThrow();
    // A code that isn't one is never logged as it is; that it was refused is (§1.2).
    expect(syncBadCommandLog("sync.live.log")).toBe("live_log_refused");
    expect(syncBadCommandLog("sync.live.open")).toBe("sync_bridge_bad_command");
    const logged: string[] = [];
    const handlers = createC3Handlers({
      setup: { state: async () => ({}) } as never,
      publish: () => undefined,
      liveLog: (code) => logged.push(code),
    });
    expect(await handlers["sync.live.log"]!({ code: "live_wait_gave_up:open=pending:joined=0" })).toEqual({ ok: true });
    expect(logged).toEqual(["live_wait_gave_up:open=pending:joined=0"]);
  });

  it("refuses an unsynced/unknown path as not_live", async () => {
    let opened = false;
    const handlers = createC3Handlers({
      setup: { state: async () => ({}) } as never,
      publish: () => undefined,
      live: () => ({
        vaultId: "v",
        open: async () => {
          opened = true;
          return { sessionId: "s", role: "bind" as const };
        },
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        outsideWrite: async () => undefined,
        end: async () => undefined,
        closeAll: async () => undefined,
        moved: () => [],
      }),
      host: () => ({ bindingFor: async () => ({ vaultId: "v" }) }) as never,
      currentRoot: () => "/vault",
      liveFileId: async () => null,
      liveReadOnly: () => false,
      liveEnabled: () => true,
    });
    await expect(handlers["sync.live.open"]!({ path: "Missing.md" })).rejects.toMatchObject({ code: "not_live" });
    expect(opened).toBe(false);
  });

  it("derives readOnly from main's role (read vault -> open readOnly true)", async () => {
    const seen: boolean[] = [];
    const handlers = createC3Handlers({
      setup: { state: async () => ({}) } as never,
      publish: () => undefined,
      live: () => ({
        vaultId: "v",
        open: async (input: { readOnly: boolean }) => {
          seen.push(input.readOnly);
          return { sessionId: "s", role: "bind" as const };
        },
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        outsideWrite: async () => undefined,
        end: async () => undefined,
        closeAll: async () => undefined,
        moved: () => [],
      }),
      host: () => ({ bindingFor: async () => ({ vaultId: "v" }) }) as never,
      currentRoot: () => "/vault",
      liveFileId: async () => "f",
      liveReadOnly: () => true,
      liveEnabled: () => true,
    });
    await handlers["sync.live.open"]!({ path: "N.md" });
    expect(seen).toEqual([true]);
  });

  it("fails closed when the role source throws", async () => {
    const seen: boolean[] = [];
    const handlers = createC3Handlers({
      setup: { state: async () => ({}) } as never,
      publish: () => undefined,
      live: () => ({
        vaultId: "v",
        open: async (input: { readOnly: boolean }) => {
          seen.push(input.readOnly);
          return { sessionId: "s", role: "bind" as const };
        },
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        outsideWrite: async () => undefined,
        end: async () => undefined,
        closeAll: async () => undefined,
        moved: () => [],
      }),
      host: () => ({ bindingFor: async () => ({ vaultId: "v" }) }) as never,
      currentRoot: () => "/vault",
      liveFileId: async () => "f",
      liveReadOnly: () => {
        throw new Error("role unavailable");
      },
      liveEnabled: () => true,
    });
    await handlers["sync.live.open"]!({ path: "N.md" });
    expect(seen).toEqual([true]);
  });
});

describe("sync command failure logging", () => {
  it("logs the command, code and HTTP status without secrets", () => {
    const error = Object.assign(new Error("nope"), { code: "needs_setup", status: 409 });
    expect(syncCommandFailureLog("sync.setup", error)).toBe("sync_command_failed:sync.setup:needs_setup:409");
    expect(syncCommandFailureLog("sync.signIn", new Error("x"))).toBe("sync_command_failed:sync.signIn:failed");
  });


});

describe("L-W1 liveEditing safety gate", () => {
  it("with the gate off, open is not_live and nothing opens", async () => {
    let opened = false;
    const handlers = createC3Handlers({
      setup: { state: async () => ({}) } as never,
      publish: () => undefined,
      live: () => ({
        vaultId: "v",
        open: async () => {
          opened = true;
          return { sessionId: "s", role: "seed" as const };
        },
        update: () => undefined,
        awareness: () => undefined,
        close: () => undefined,
        outsideWrite: async () => undefined,
        end: async () => undefined,
        closeAll: async () => undefined,
        moved: () => [],
      }),
      host: () => ({ bindingFor: async () => ({ vaultId: "v" }) }) as never,
      currentRoot: () => "/vault",
      liveFileId: async () => "f",
      liveReadOnly: () => false,
      liveEnabled: () => false,
    });
    await expect(handlers["sync.live.open"]!({ path: "N.md" })).rejects.toMatchObject({ code: "not_live" });
    expect(opened).toBe(false);
  });
});
