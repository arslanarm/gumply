import { Extension } from "@tiptap/core";
import { WINDOWING_ENABLED, windowingEnabled } from "./config.js";
import { BlockHeightCache } from "./height-cache.js";
import { createWindowPlugin, revealWindowIndex, windowKey, visibleBlockWindow, WINDOW_PLACEHOLDER_CLASS, wrapNodeViews } from "./window-plugin.js";

export {
  WINDOWING_ENABLED,
  WINDOW_THRESHOLD_BLOCKS,
  WINDOW_MARGIN_BLOCKS,
  WINDOW_INITIAL_BLOCKS,
  windowingEnabled,
} from "./config.js";
export { BlockHeightCache } from "./height-cache.js";
export { createPlaceholderNodeView, placeholderHeight } from "./placeholder.js";
export { createWindowPlugin, revealWindowIndex, windowKey, visibleBlockWindow, WINDOW_PLACEHOLDER_CLASS, wrapNodeViews };

export interface WindowingOptions {
  /** `null` follows config.ts; tests pass `true` explicitly. */
  enabled: boolean | null;
}

export const Windowing = Extension.create<WindowingOptions>({
  name: "gumplyWindowing",
  addOptions() {
    return { enabled: null };
  },
  addProseMirrorPlugins() {
    if (!(this.options.enabled ?? windowingEnabled())) return [];
    const cache = new BlockHeightCache();
    // TipTap passes extensionManager.nodeViews as a direct view prop, which wins over a plugin's
    // nodeViews prop; wrap the manager's map itself so every extension/embed node view is covered.
    const manager = this.editor.extensionManager;
    const originals = manager.nodeViews as Record<string, never>;
    const wrapped = wrapNodeViews(this.editor.schema, originals, cache);
    Object.defineProperty(manager, "nodeViews", {
      configurable: true,
      get: () => wrapped,
    });
    return [createWindowPlugin({ cache })];
  },
});
