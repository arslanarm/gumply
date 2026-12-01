/**
 * Dropping OS files into a gallery/carousel block (#earjyuex): image files go
 * through the same upload path as the file picker. Image blocks dragged from
 * the page are moved into the block by the block gutter's drag handling.
 */
import type { Editor } from "@tiptap/react";
import { requestImageBlockUpload } from "./upload.js";

/** Whether the drag carries OS files the block might take. */
export function hasImageDrop(data: DataTransfer | null | undefined): boolean {
  return data?.types.includes("Files") ?? false;
}

/** Whether the drag carries OS files at all (so a non-image file can be ignored quietly). */
export function hasFileDrop(data: DataTransfer | null | undefined): boolean {
  return data?.types.includes("Files") ?? false;
}

/** Upload the dropped image files into the block. Returns false when there are none. */
export function handleImageBlockDrop(editor: Editor, blockPos: number, data: DataTransfer): boolean {
  const files = [...data.files].filter((file) => file.type.startsWith("image/"));
  if (files.length === 0) return false;
  requestImageBlockUpload(blockPos, files);
  return true;
}
