# Working on Gumply (for any coding agent; same as CLAUDE.md)

Read and follow **[docs/engineering.md](docs/engineering.md)** before writing code. Its rules apply to every change; reviewers check them.

The short version:
1. Never lose the user's text; a duplicate is better than a loss; never decide "same" by comparing text.
2. Never fail silently: log a code, tell the person when a feature degrades.
3. Core logic is host-neutral: hosts (desktop, browser Worker, Tauri/Rust) plug in through ports and adapters.
4. Writes are atomic through the shared helpers; formats that cross a process, disk or network are versioned, and wire changes ship in two releases.
5. Every fix starts with a failing test; every rule has a test that fails without it.
6. No note text, paths, keys or personal data in logs or the repo.

Also see [CONTRIBUTING.md](CONTRIBUTING.md) (build and test) and [docs/file-format.md](docs/file-format.md) (what Gumply may write).
