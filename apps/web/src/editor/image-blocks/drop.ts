/**
 * Drag and drop into a gallery/carousel block (#earjyuex): OS image files are
 * uploaded through the same path as the file picker, and an image dragged from
 * inside Gumply (a vault path) is appended by reference. Anything else is left
 * to the page.
 */
import type { Editor } from "@tiptap/react";
import { BOARD_DRAG_MIME } from "../../board/constants.js";
import { isImagePath } from "../../lib/image-viewer.js";
import { appendVaultImagesToBlock, imageBlockRef } from "./commands.js";
import { requestImageBlockUpload } from "./upload.js";

/**
 * Whether the drag carries something this block can take (a file or a vault
 * image path). During dragover the data store is protected, so only the type
 * list may be read; the path is read on drop.
 */
export function hasImageDrop(data: DataTransfer | null | undefined): boolean {
  if (!data) return false;
  return data.types.includes("Files") || data.types.includes(BOARD_DRAG_MIME);
}

/** Whether the drag carries OS files at all (so a non-image file can be ignored quietly). */
export function hasFileDrop(data: DataTransfer | null | undefined): boolean {
  return data?.types.includes("Files") ?? false;
}

/** Append what was dropped. Returns false when the block ignores it. */
export function handleImageBlockDrop(editor: Editor, blockPos: number, data: DataTransfer): boolean {
  const files = [...data.files].filter((file) => file.type.startsWith("image/"));
  if (files.length > 0) {
    requestImageBlockUpload(blockPos, files);
    return true;
  }
  const path = data.getData(BOARD_DRAG_MIME);
  if (!path || !isImagePath(path)) return false;
  const block = imageBlockRef(editor.state, blockPos);
  if (!block) return false;
  const name = path.slice(path.lastIndexOf("/") + 1) || path;
  const tr = appendVaultImagesToBlock(editor.state, block, [{ path, name, modified: "" }]);
  if (!tr) return false;
  editor.view.dispatch(tr);
  editor.view.focus();
  return true;
}
