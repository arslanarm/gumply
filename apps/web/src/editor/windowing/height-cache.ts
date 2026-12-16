import type { Node as PMNode } from "prosemirror-model";

export interface BlockHeight {
  height: number;
  width: number;
}

const DEFAULT_BLOCK_HEIGHT = 28;

function estimateBlockHeight(node: PMNode): number {
  switch (node.type.name) {
    case "heading": {
      const level = Number(node.attrs.level ?? 1);
      return level <= 1 ? 44 : level === 2 ? 36 : 30;
    }
    case "codeBlock":
    case "rawBlock":
      return Math.max(64, Math.min(480, 24 * Math.max(2, String(node.textContent).split("\n").length)));
    case "table":
      return 160;
    case "imageBlock":
    case "gallery":
      return 220;
    case "boardEmbed":
    case "baseEmbed":
    case "webEmbed":
    case "pageEmbed":
      return 180;
    case "callout":
      return 96;
    case "bulletList":
    case "orderedList":
    case "taskList":
      return 64;
    case "blockquote":
      return 64;
    case "columns":
      return 160;
    default: {
      const text = node.textContent;
      if (!text) return DEFAULT_BLOCK_HEIGHT;
      return Math.max(DEFAULT_BLOCK_HEIGHT, Math.min(480, Math.ceil(text.length / 92) * 24 + 4));
    }
  }
}

export class BlockHeightCache {
  private sizes = new WeakMap<PMNode, BlockHeight>();
  private width = 0;

  setWidth(width: number): boolean {
    if (!Number.isFinite(width) || width <= 0) return false;
    if (Math.abs(this.width - width) < 1) return false;
    this.width = width;
    this.sizes = new WeakMap();
    return true;
  }

  get(node: PMNode): BlockHeight | undefined {
    return this.sizes.get(node);
  }

  set(node: PMNode, height: number, width = this.width): void {
    if (!Number.isFinite(height) || height <= 0) return;
    this.sizes.set(node, { height, width });
  }

  estimate(node: PMNode): number {
    return this.sizes.get(node)?.height ?? estimateBlockHeight(node);
  }
}
