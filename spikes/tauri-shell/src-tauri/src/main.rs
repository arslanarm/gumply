// #kfi4da3e: a throwaway Tauri shell around Gumply's browser build (engine in a Worker over OPFS).
// It prints, on stdout, for the CI job that measures it:
// - `page_loaded_ms <n>`: from process start to the first page load finishing;
// - `probe <json>`: what works in this webview (the editor, the Worker engine, OPFS, WebCrypto);
// and quits by itself after `GUMPLY_SPIKE_SECONDS` (default 60), so the job can sample its memory.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::time::{Duration, Instant};
use tauri::webview::PageLoadEvent;
use tauri::Manager;

/// Runs in the page: starts the demo vault (the browser app's first run), waits for the editor,
/// tries the WebCrypto the sync engine uses, and leaves the results as JSON in the title.
const PROBE: &str = r#"
(async () => {
  const out = { secureContext: window.isSecureContext, userAgent: navigator.userAgent };
  const started = performance.now();
  const until = async (find, ms) => {
    for (const end = performance.now() + ms; performance.now() < end; ) {
      const found = find();
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  };
  try {
    out.worker = typeof Worker === "function";
    out.opfs = typeof navigator.storage?.getDirectory === "function" ? await navigator.storage.getDirectory().then(() => true, (e) => String(e)) : false;
    for (const [name, algorithm, usages] of [
      ["ed25519", { name: "Ed25519" }, ["sign", "verify"]],
      ["x25519", { name: "X25519" }, ["deriveBits"]],
      ["aesGcm", { name: "AES-GCM", length: 256 }, ["encrypt", "decrypt"]],
    ]) {
      out[name] = await crypto.subtle.generateKey(algorithm, true, usages).then(() => true, (e) => String(e));
    }
    const demo = await until(() => document.querySelector('[data-testid="browser-start-demo"]'), 20000);
    out.firstRun = Boolean(demo);
    demo?.click();
    (await until(() => document.querySelector('[data-testid="browser-first-run-continue"]'), 10000))?.click();
    const editor = await until(() => document.querySelector('[data-testid="editor-content"] .ProseMirror, [data-testid="editor"] .ProseMirror'), 30000);
    out.editor = Boolean(editor);
    out.editorMs = editor ? Math.round(performance.now() - started) : null;
    if (editor) {
      editor.focus();
      const before = editor.textContent.length;
      document.execCommand("insertText", false, " typed-in-tauri");
      out.typed = editor.textContent.length > before;
    }
  } catch (error) {
    out.error = String(error);
  }
  document.title = "probe:" + JSON.stringify(out);
})();
"#;

fn main() {
    let started = Instant::now();
    let seconds: u64 = std::env::var("GUMPLY_SPIKE_SECONDS").ok().and_then(|s| s.parse().ok()).unwrap_or(60);
    tauri::Builder::default()
        .on_page_load(move |webview, payload| {
            if payload.event() == PageLoadEvent::Finished {
                println!("page_loaded_ms {}", started.elapsed().as_millis());
                // The probe runs only once the app's page is there; evaluated earlier it lands in an empty view.
                let webview = webview.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(3));
                    let _ = webview.eval(PROBE);
                });
            }
        })
        .setup(move |app| {
            let window = app.get_webview_window("main").expect("main window");
            std::thread::spawn(move || {
                let end = started + Duration::from_secs(seconds);
                let mut printed = false;
                while Instant::now() < end {
                    std::thread::sleep(Duration::from_millis(250));
                    if printed {
                        continue;
                    }
                    let title = window.title().unwrap_or_default();
                    if let Some(json) = title.strip_prefix("probe:") {
                        println!("probe {}", json);
                        printed = true;
                    }
                }
                if !printed {
                    println!("probe {{\"error\":\"no result\"}}");
                }
                std::process::exit(0);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running the Tauri spike");
}
