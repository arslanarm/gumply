# Engineering guidelines

How code is written in Gumply. Every change follows these rules, and reviewers check them. When a rule and a task disagree, ask in the task's thread before writing code.

**New code follows every rule. Existing code that breaks a rule is not converted as a side effect of an unrelated change** (that would break §1.4): when you touch such a file, say so in the hand-in, and its conversion gets its own task. Known, accepted exceptions are listed in §12.

Gumply runs the same notes engine in three hosts: the **desktop app**, the **browser app** (gumply.plony.kz, the engine in a Worker) and, from 1.2 on, a **Tauri shell with Rust**. Most rules below exist so that one piece of logic runs unchanged in all three.

## 1. Non-negotiables

1. **Never lose the user's text.** A save never changes bytes the user didn't touch (see [CONTRIBUTING](../CONTRIBUTING.md) and [file-format](file-format.md)). When two edits can't be merged, keep both: a conflict copy, a "(kept from a live edit)" paragraph, or a visible duplicate. **A duplicate is always better than a loss.** Never decide "these are the same thing" by comparing text; decide by identity (ids, hashes of the whole thing, CRDT ids). Text equality may *narrow* a match that identity already made; it never decides one alone, and never justifies deleting anything.
2. **Never fail silently.** Every error that drops work, skips a step or degrades a feature is logged with a code and, if the person would notice, shown. "It just didn't happen" is a bug.
3. **Privacy.** No note text, names or paths of the user's notes, absolute paths, keys, tokens or email addresses in logs, errors, analytics or crash reports. Logs carry codes and counts. Gumply's own files may be named (`.gumply/…`, files in the sync folder); a user's note is logged as a kind (`page`, `board`, `attachment`) or a short hash of its path, never its name.
4. **One task, one change.** A commit does what its task says; refactors and drive-by fixes go to their own task.

## 2. Architecture: core, ports, adapters

```
packages/core          shared types, the file format, pure logic (no I/O)
packages/sync-engine   sync and live editing logic + its ports
apps/server            the local vault engine (index, search, saves)
apps/web               UI + the browser engine (Worker)
apps/desktop           the Electron host
crates/                Rust (from 1.2): core logic ported for speed, Tauri host
```

- **Core logic is pure and host-neutral.** It never imports `node:*`, `electron`, `window`, `document`, `fetch`, `indexedDB`, `navigator`, Tauri APIs or `Date.now()` directly. It takes what it needs through a **port**: a small interface it owns.
- **Ports** live next to the logic that uses them, named for what they do: `PlatformFs`, `PlatformCrypto`, `PlatformPath`, `PlatformStream` (see `packages/sync-engine/src/platform-*.ts`), `VaultStorageBackend` (`apps/web/src/engine/storage/backend.ts`). Add a port before adding a host call. A port is the minimum the logic needs, not a mirror of `fs`.
- **Adapters** implement a port for one host: `node-platform.ts`, `browser-platform.ts`, and a Tauri/Rust one. An adapter contains no decisions, only translation. If an adapter grows an `if` about what the product should do, that logic belongs in core.
- **Time, timers, randomness and ids are ports too** (`Clock` with `now()` and `setTimeout`/`setInterval`, `Random`). Tests control them; nothing sleeps on the real clock in a unit test.
- **Hosts wire it together** in one place (the composition root): the desktop main process, the browser Worker entry, the Tauri `main.rs`. Nowhere else constructs adapters.
- **The UI talks to the engine through one typed message boundary** (the bridge / Worker messages / Tauri commands). Messages are plain data (JSON-serialisable or bytes), versioned when they cross a process or the network (§6).
- **Dependencies point inward:** UI → engine → core. Core never imports UI or host code. A cycle is a design error; split the module.

## 3. Writing modules

- **Small, single-purpose modules.** One concept per file; a file over ~500 lines or a function over ~60 lines needs a reason. Name files for what they hold (`fs-retry.ts`, `merge-page.ts`), not `utils.ts`/`helpers.ts`.
- **Pure first.** Put decisions in pure functions (`decide(state, input) → action`) and keep side effects in a thin shell around them. Pure functions get the unit tests; the shell gets an integration test.
- **Explicit state.** A long-lived thing with states (a live session, a sync round, a socket) is a small state machine with named states and transitions, not a cloud of booleans. Every transition that can fail says where it goes on failure.
- **No hidden globals.** No module-level mutable state outside the composition root. Pass dependencies in.
- **Abstract on the second real use, not the first.** Duplicate once; extract when the second caller exists and the shape is clear. Don't build frameworks for one caller.
- **Prefer data over code paths.** Tables of rules (e.g. which errors are retried) beat chains of `if`.
- **Comments say why**, not what: the reason a rule exists, the bug it prevents (`(#task-id)`), the invariant it relies on. Delete comments that restate the code.

## 4. TypeScript

- `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` (see `tsconfig.base.json`). **No `any`**; use `unknown` and narrow. No `as` casts except at a validated boundary, or to reach a library's untyped internals (e.g. Yjs `item.content.type`), each with a comment saying why.
- **Validate at the boundary, trust inside.** Data from disk, the network, another process or the user is parsed into a typed value once (with a schema/validator), at the edge. Inner code takes the typed value.
- **Errors:** throw `Error` subclasses (or return a result union) that carry a **stable string code** (`folder_not_writable`, `session_not_found`). Callers branch on the code, never on the message. Messages shown to people come from i18n by code.
- **Async:** every `await` that can hang has a timeout or an `AbortSignal`. Never fire-and-forget a promise without `.catch` that logs a code. Serialise writers to one resource (a lock/queue), don't rely on timing.
- **Discriminated unions** for messages and states (`{ type: "joined", ... } | { type: "ended", reason }`), with exhaustive `switch` (`never` check).
- Formatting: the repo's `.editorconfig`; keep imports sorted and type-only imports as `import type`.

## 5. Rust (crates/, from 1.2)

- **Workspace** under `crates/` with one crate per concern (e.g. `gumply-layout`, `gumply-store`, `gumply-tauri`). Library crates are host-neutral: they compile to **native and `wasm32-unknown-unknown`** unless a crate is explicitly host-only (the Tauri shell, OS integration).
- **Edition 2024**, a pinned toolchain (`rust-toolchain.toml`). `cargo fmt` and `cargo clippy -- -D warnings` must be clean.
- **No `unwrap`/`expect`/`panic!` in non-test code** except for proven invariants, with a comment. Errors are enums (`thiserror`) with the same stable codes as TS; across the boundary they become `{ code, details }`.
- **No `unsafe`** without a reviewed reason in a `// SAFETY:` comment.
- **The TS ↔ Rust boundary is narrow and typed:** a few coarse calls with plain data (`serde`), not chatty per-item calls. Types on both sides are generated from one source (e.g. `ts-rs`/`specta`), never hand-copied.
- **One source of truth per piece of logic.** When something moves to Rust, the TS version is deleted (or becomes a thin wrapper) in the same task, and the browser uses the same crate through WASM. Never keep two implementations "in sync" by hand.
- **Dependencies:** few, well-maintained, permissive licences (MIT/Apache/BSD); each new crate is named in the task and added to the notices. `cargo deny`/`cargo audit` clean.
- Port a hot path only after measuring it (§9), and keep the same tests passing against both the old and the new code before the old is removed.
- **The first Rust task is the plumbing, before any port:** the workspace, the toolchain in CI, the WASM build inside the web build and the desktop build, notices and licences. Only then can a port delete its TS version in the same task.

## 6. Data, files and wire formats

- **Writes are atomic: use `atomicWrite(path, bytes)`** (`packages/sync-engine/src/fs-retry.ts`; until it lands, the sequence temp → `fsync` → `renameWithRetry` → `syncDirectory`). Never write a user's file in place, and never hand-copy the sequence. Windows refuses some operations (directory fsync, renaming open files): the helpers know.
- **Retry only what is transient** (EBUSY/EPERM/EACCES on rename/unlink, network 5xx) with bounded backoff and a log line per retry; fail at once on permanent errors with a clear code.
- **Every format that crosses a process, the disk or the network is versioned.** For live frames the version is the first byte of the encrypted payload (`decodeLivePayload`, version 1); the plaintext LIVE header has none, so a header change needs a new message type. A reader accepts the version it knows and rejects (with a code) or safely ignores what it doesn't. Adding a field to an existing version is only allowed where old readers ignore unknown fields. **Change the wire only in two releases:** first teach readers the new version, then start sending it. One release is enough only for a purely additive change that older readers keep and ignore with no loss and no misreading (e.g. a new Y.Doc root that old clients store and forward untouched), where the new reader falls back safely (keeps a duplicate) when the data is missing; say so in the hand-in. Never ship a change that makes an older peer drop data. Every server-protocol change updates `packages/sync-test-server/test/contract.ts`, which also runs against the real sync-api.
- **Encrypted payloads** carry no plaintext metadata beyond what the protocol needs. Keys never leave their owner (the Worker, the main process, the Rust store); the UI sees ciphertext or results only.
- **CRDT/live editing:** there is no "move" in Yjs; anything that deletes and re-inserts must keep what another device typed into the deleted part (see #7igefiqq). Send a device's own updates, not merged state, when the difference matters.

## 7. Errors, logs and the person

- Log lines are `area_event:code[:detail]` with counts or durations, e.g. `live_rejoin_refused:not_member`, `fs_retry:rename:EPERM:2`. One line per event, not per byte.
- When a feature degrades (live editing unavailable, sync paused, folder not writable), the UI says so in plain words with a next step ("Choose another folder…"). Silent degradation is a bug (§1.2).
- All user-facing text goes through i18n (en + ru; Russian is gender-neutral). No string literals in components.

## 8. Tests

- **Every fix starts with a test that fails on the old code** (say so in the hand-in). Every new rule has a test that fails when the rule is removed (mutation check), and the hand-in lists the mutations tried.
- **Mutations are per site:** the test that fails must be the one for that site, not one that breaks because the mutant also hurts another caller. Mutate the real wiring (the call site in the host or engine), not only a class that tests drive through fakes.
- **Unit tests** cover pure logic through ports with fakes (in-memory fs, fixed clock, seeded random). No real network, no fixed ports, no sleeps on the real clock.
- **Property / randomized tests** for merge, CRDT and conflict logic: fixed seeds checked in, both orders of peers, repeated and unique texts. Invariants: no word lost, peers converge. Checked-in seeds aren't enough on their own: the hand-in says how many **further** seeds were run, and reviewers run a fresh range.
- **Byte-for-byte file tests** for anything that writes user files.
- **e2e** (Playwright, desktop under xvfb) for user flows. A rerun may diagnose load noise, but a failure that passes on rerun still gets its own task (keep its artifacts); never "rerun until green" and move on. A fix for lost text or for live editing includes the two-device e2e (desktop and, where it applies, browser), or the hand-in says why not.
- Run the tests for the modules you touched, plus typecheck, before hand-in. The full suite runs once per batch.

## 9. Performance

- **Measure before optimising** and put the numbers in the task (before/after, same data: `scripts/perf/make-vault.mjs --seed 1`). Budgets live in the wiki page `dev/performance-budget`.
- **No whole-document or whole-vault work per keystroke** or per frame. Work proportional to the change.
- Hot loops use flat data (typed arrays, indices) instead of object graphs; that alone was 3× for the graph layout. Move a hot path to Rust/WASM only when the flat-data version isn't enough.
- Long work runs off the UI thread (Worker, main process, Rust) and is cancellable.

## 10. UI

- Design tokens only (colours, spacing, radii) so light and dark both work. Keyboard: everything reachable, focus visible, Esc closes, Tab never leaves the editor body unexpectedly. Native inputs are tested with trusted events.
- Show state honestly: loading, saving, offline, live, unavailable.

## 11. Commits, hand-ins and reviews

- Commit messages: `type(area): what changed for the person (#task-id)`, for example `fix(sync): a folder fsync Windows refuses no longer fails saves (#4agaezh5)`. No personal handles of people, no paths from your machine.
- A CHANGELOG line under `## Unreleased`, written for users: what they'll notice, in plain words.
- Never commit secrets, personal data, local paths, real-desktop screenshots, `zz-owner/` or generated build output. Never hand-edit `package-lock.json` or `Cargo.lock`.
- The hand-in states: the head sha, `git log main..HEAD`, what was tested (commands and counts), the mutations tried, and anything not done.
- **Review checklist** (reviewers): the rules above, especially §1 (data loss, silent failure, privacy), §2 (no host calls in core), §6 (atomic writes, versioned formats), and that the tests fail without the change.
- **Review recipe:** re-read the task thread (decisions change during a task); check `git log main..<head>` is only this task; review a clean export of `git merge-tree --write-tree main <head>` and check its exit code; run the touched tests there; mutate the real wiring; run fresh fuzz seeds where there are any. Approval merges exactly the head: a task that must not merge anything (a spike, a report) hands in an empty branch.

## 12. Known exceptions (accepted, tracked)

These break a rule today on purpose or for history; reviewers don't block on them, and they are fixed only in their own task.
- **Resume sends merged state.** After an app restart, the live resume sends `encodeStateAsUpdate(sessionDoc)` (§6 asks for own updates). Accepted on #qbhjkdc5 because the outbox resend goes first; if compaction is ever enabled or that order changes, switch resume to own updates first (addendum #7igefiqq / #qbhjkdc5).
- **`Date.now()` and real timers in `packages/sync-engine`** (e.g. `live-sessions.ts`) predate §2's clock port. New code takes a clock; converting the old calls is its own task.

