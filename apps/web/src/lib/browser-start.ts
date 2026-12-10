/**
 * Browser build only (plan/web-app §3): the first-visit choice, persistence and
 * the permanent note. Nothing here runs in the desktop or server-backed app.
 *
 * A fresh browser profile has no vault; the user picks **empty** or **demo**
 * before the engine's first list. The choice is kept in localStorage and read
 * by the Worker init at creation time, so "demo" arms the existing demo seed.
 */

const STARTED_KEY = "gumply:browser-started";
const DEMO_KEY = "gumply:browser-demo";
const PERSIST_KEY = "gumply:persist-result";
const FIRST_SEEN_KEY = "gumply:first-seen";

export type StartMode = "empty" | "demo";
export type PersistResult = "granted" | "denied" | "unsupported";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function browserStarted(): boolean {
  return storage()?.getItem(STARTED_KEY) === "1";
}

/** The chosen start for this profile; empty until the first visit is answered. */
export function browserStartMode(): StartMode {
  return storage()?.getItem(DEMO_KEY) === "1" ? "demo" : "empty";
}

/**
 * The demo choice is one-shot: it arms the demo for the first vault only, so a
 * vault created later starts empty.
 */
export function consumeDemoStart(): boolean {
  const demo = browserStartMode() === "demo";
  if (demo) storage()?.setItem(DEMO_KEY, "0");
  return demo;
}

/** The vault's first-seen time (ms), set at the first-visit choice. */
export function firstSeenAt(): number | null {
  const value = Number(storage()?.getItem(FIRST_SEEN_KEY) ?? "");
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function storedPersistResult(): PersistResult | null {
  const value = storage()?.getItem(PERSIST_KEY);
  return value === "granted" || value === "denied" || value === "unsupported" ? value : null;
}

/** The warning key to show for a persist() result (the permanent note adds the rest). */
export function persistMessageKey(result: PersistResult): "browser.persistGranted" | "browser.persistDenied" | "browser.persistUnsupported" {
  if (result === "granted") return "browser.persistGranted";
  if (result === "unsupported") return "browser.persistUnsupported";
  return "browser.persistDenied";
}

/**
 * Ask the browser to keep this origin's storage; never throws and never hangs.
 * Firefox can leave persist() pending (a prompt/gesture rule), so it is bounded.
 */
export async function requestPersistence(): Promise<PersistResult> {
  const api = typeof navigator === "undefined" ? undefined : navigator.storage;
  if (!api || typeof api.persist !== "function") {
    // A genuine "this browser can't": safe to remember.
    storage()?.setItem(PERSIST_KEY, "unsupported");
    return "unsupported";
  }
  const answer = Promise.resolve()
    .then(() => api.persist())
    .then((granted) => (granted ? "granted" : "denied") as PersistResult)
    .catch(() => "denied" as PersistResult);
  // If the prompt times out but the user answers later, keep the real result
  // (a timed-out "unsupported" must not stick forever).
  void answer.then((result) => {
    try {
      storage()?.setItem(PERSIST_KEY, result);
    } catch {
      // storage unavailable: nothing to keep
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PersistResult>((resolve) => {
    timer = setTimeout(() => resolve("unsupported"), 3000);
  });
  const result = await Promise.race([answer, timeout]);
  if (timer !== undefined) clearTimeout(timer);
  // A timeout is NOT stored here: the `answer` above stores the real result if
  // it ever arrives, and the next boot asks again meanwhile.
  return result;
}

/**
 * On boot, if a result was never stored (the tab closed during the permission
 * prompt), ask again. Returns the stored result when there is one.
 */
export async function ensurePersistenceResult(): Promise<PersistResult | null> {
  const stored = storedPersistResult();
  if (stored) return stored;
  if (!browserStarted()) return null; // the first-visit choice will ask
  return requestPersistence();
}

/** Record the first-visit choice, ask for persistence and remember its result. */
export async function chooseBrowserStart(mode: StartMode): Promise<PersistResult> {
  const store = storage();
  store?.setItem(STARTED_KEY, "1");
  store?.setItem(DEMO_KEY, mode === "demo" ? "1" : "0");
  if (!store?.getItem(FIRST_SEEN_KEY)) store?.setItem(FIRST_SEEN_KEY, String(Date.now()));
  return requestPersistence();
}

export interface StorageEstimate {
  used: number | null;
  available: number | null;
}

/** Settings' used / available numbers from `navigator.storage.estimate()`. */
export async function storageEstimate(): Promise<StorageEstimate> {
  const api = typeof navigator === "undefined" ? undefined : navigator.storage;
  if (!api || typeof api.estimate !== "function") return { used: null, available: null };
  try {
    const { usage, quota } = await api.estimate();
    return {
      used: typeof usage === "number" ? usage : null,
      available: typeof quota === "number" && typeof usage === "number" ? quota - usage : typeof quota === "number" ? quota : null,
    };
  } catch {
    return { used: null, available: null };
  }
}
