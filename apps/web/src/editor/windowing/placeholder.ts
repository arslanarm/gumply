import type { Node as PMNode } from "prosemirror-model";
import type { NodeView } from "prosemirror-view";
import { BlockHeightCache } from "./height-cache.js";

export const WINDOW_PLACEHOLDER_CLASS = "gumply-window-placeholder";

export function placeholderHeight(node: PMNode, cache: BlockHeightCache): number {
  return Math.round(cache.estimate(node));
}

export function createPlaceholderNodeView(
  node: PMNode,
  cache: BlockHeightCache,
  onMutation: () => void,
): NodeView {
  let current = node;
  const dom = document.createElement("div");
  dom.className = WINDOW_PLACEHOLDER_CLASS;
  dom.contentEditable = "false";
  dom.setAttribute("aria-hidden", "true");
  dom.style.boxSizing = "border-box";
  dom.style.width = "100%";
  dom.style.overflow = "hidden";
  dom.style.pointerEvents = "auto";
  const applyHeight = () => {
    dom.style.height = `${placeholderHeight(current, cache)}px`;
  };
  applyHeight();

  return {
    dom,
    update(next) {
      if (next.type !== current.type) return false;
      current = next;
      applyHeight();
      return true;
    },
    ignoreMutation(mutation) {
      if (mutation.type === "selection") return true;
      console.warn(`[gumply window] window_placeholder_mutation:${mutation.type}`);
      queueMicrotask(onMutation);
      return true;
    },
    stopEvent() {
      return false;
    },
    destroy() {
      dom.removeAttribute("data-window-placeholder");
    },
  };
}
