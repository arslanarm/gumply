# Working on Gumply

Instructions for any coding agent (Claude Code, opencode, Codex, Gemini and others). `CLAUDE.md` is a link to this file, so there is one copy.

Gumply is a notes app: the simplicity of Notion with Obsidian's visualizations. It has a web app, a desktop app (Electron), a sync server and live editing, all sharing one core.

## The rules

Read and follow **[docs/engineering.md](docs/engineering.md)** before writing code. Its rules apply to every change, and reviewers check them. The short version:

1. Never lose the user's text. A duplicate is better than a loss. Never decide "same" by comparing text.
2. Never fail silently. Log a code, and tell the person when a feature degrades.
3. Core logic is host-neutral. Hosts (desktop, browser Worker, Tauri/Rust) plug in through ports and adapters.
4. Writes are atomic, through the shared helpers. Formats that cross a process, disk or network are versioned, and wire changes ship in two releases.
5. Every fix starts with a failing test. Every rule has a test that fails without it.
6. No note text, paths, keys or personal data in logs or the repo.

Also see [CONTRIBUTING.md](CONTRIBUTING.md) for build and test, and [docs/file-format.md](docs/file-format.md) for what Gumply may write to a vault.

## How a change is made

- **One task, one branch,** started from the current main.
- **Failing test first.** Show that the test fails without your change and passes with it.
- **Check what your change touches.** Before you hand in, run:
  - the tests for the modules you changed: `npm test -- <path>`;
  - `npm run typecheck`, which must be clean.

  For docs, copy, translation or config-only changes, a typecheck is enough.
- **Desktop end-to-end tests** run only through `npm run desktop:test` (`apps/desktop/scripts/test.mjs`). It builds first, runs under a virtual display, and isolates the app from your session. Run a single spec with `node apps/desktop/scripts/test.mjs <spec>`. Sync specs called any other way skip silently.
- **Full suite:** don't run it for every change. It runs once per batch of approved work, before the batch lands on main.
- **Unit tests never bind fixed ports.** Take a free port from the OS. End-to-end runs use their own ports from the environment (`GUMPLY_PORT`, `GUMPLY_WEB_PORT`, `GUMPLY_DESKTOP_PORT`). Never bind the dev ports 5173 and 8787.
- **User-visible changes** get a line in [CHANGELOG.md](CHANGELOG.md), written for users.
- **Hand in** with:
  - the commit;
  - the files you touched;
  - the tests you ran and their counts.

  Say what you didn't run, and why.

## When you're unsure

- Read the whole task thread before starting and before handing in, including any rulings in it. If you disagree with a ruling, give your evidence and wait for an answer. Don't hand in against it.
- A design question (a format, a sync rule, what the user should see) is decided before coding, not by the reviewer afterwards.
- If something you were asked to do would lose user data or break a rule above, stop and say so.

## Don't

- Commit secrets, personal data, local machine paths or screenshots of a real desktop.
- Put `@handles` in commit messages. They notify people.
- Loosen a test to make it pass. Find out why it fails.
- Hand-merge `package-lock.json`. Take main's version, apply only your own dependency change, and check that the lockfile diff has nothing unrelated in it. Install with `npm ci` when you aren't changing dependencies.
- Use a bare `git stash`. The stash is shared between worktrees.
