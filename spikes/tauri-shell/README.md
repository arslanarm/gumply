# Tauri shell spike (#kfi4da3e)

Throwaway. Not part of the app, never merged to main. It answers, for the Rust evaluation
(`report/rust-evaluation`), what a Tauri shell around Gumply's **browser build** (the engine in a
Worker over OPFS, no Node) costs and whether it works in WebKitGTK:

- the binary and `.deb` size;
- memory (RSS/PSS of the whole process tree) at 10, 20, 30, 45, 60 and 80 s (under `dbus-run-session`: without a session bus WebKitGTK waits ~30 s before it loads the page), next to today's Electron app
  on the same runner;
- the first page load, and a probe in the page: the editor after starting the demo vault, typing,
  the Worker, OPFS, and WebCrypto Ed25519 / X25519 / AES-GCM (what the sync engine uses).

Run only by `.github/workflows/spike-tauri.yml`, on a push to a `spike/kfi4da3e-*` branch. This
machine has no WebKitGTK, so nothing here is built locally.

What it does not show: the desktop's Node side (the local server, the sync engine, MCP, the
updater) has no Tauri equivalent here. The browser build stands in for it, as on gumply.plony.kz.
