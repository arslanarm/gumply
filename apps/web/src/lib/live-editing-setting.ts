/**
 * #rhvuk939: the browser's own switch for live editing (the build has its kill switch too).
 * On unless turned off here; kept per browser, like the shared-computer choice.
 */
const KEY = "gumply:live-editing";

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function liveEditingOn(): boolean {
  return storage()?.getItem(KEY) !== "off";
}

export function setLiveEditingOn(on: boolean): void {
  const store = storage();
  if (!store) return;
  if (on) store.removeItem(KEY);
  else store.setItem(KEY, "off");
}
