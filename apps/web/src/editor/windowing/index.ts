import { Extension } from "@tiptap/core";
import { WINDOWING_ENABLED, windowingEnabled } from "./config.js";
import { BlockHeightCache } from "./height-cache.js";
import { createWindowPlugin, revealWindowIndex, windowKey, visibleBlockWindow, WINDOW_PLACEHOLDER_CLASS } from "./window-plugin.js";

export {
  WINDOWING_ENABLED,
  WINDOW_THRESHOLD_BLOCKS,
  WINDOW_MARGIN_BLOCKS,
  WINDOW_INITIAL_BLOCKS,
  windowingEnabled,
} from "./config.js";
export { BlockHeightCache } from "./height-cache.js";
export { createPlaceholderNodeView, placeholderHeight } from "./placeholder.js";
export { createWindowPlugin, revealWindowIndex, windowKey, visibleBlockWindow, WINDOW_PLACEHOLDER_CLASS };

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
    return [
      createWindowPlugin({
        schema: this.editor.schema,
        cache,
        getNodeViews: () => this.editor.extensionManager.nodeViews as never,
      }),
    ];
  },
});
