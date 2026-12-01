/**
 * The gallery/carousel Add chooser (#earjyuex): the vault's images first, with
 * multi-select and search, and "Upload from computer…" as the second path. It
 * appends the picked images by reference in one transaction and gives focus
 * back to the block.
 */
import type { VaultImage } from "@gumply/core";
import type { Editor } from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api/client.js";
import { useT } from "../i18n/index.js";
import { errorMessage } from "../lib/errors.js";
import { appendVaultImagesToBlock, imageBlockRef } from "../editor/image-blocks/commands.js";
import { VaultImageList } from "./VaultImageList.js";

export interface ImageBlockPickerProps {
  editor: Editor;
  blockPos: number;
  /** "Upload from computer…": the block opens its own file input. */
  onUpload: () => void;
  onClose: () => void;
  onError: (message: string) => void;
}

export function ImageBlockPicker({ editor, blockPos, onUpload, onClose, onError }: ImageBlockPickerProps) {
  const t = useT();
  const [images, setImages] = useState<VaultImage[] | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const ref = useRef<HTMLDivElement | null>(null);
  const items = useRef(new Map<string, HTMLButtonElement>());
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    api
      .listImages()
      .then(setImages)
      .catch((caught: unknown) => {
        setImages([]);
        onErrorRef.current(errorMessage(caught));
      });
  }, []);

  // Put keyboard focus on the first tile once the list is there, so arrows work.
  // With an empty list the dialog itself takes focus, so Escape still does.
  useEffect(() => {
    if (images === null) return;
    const first = items.current.values().next();
    if (!first.done) first.value.focus();
    else ref.current?.focus();
  }, [images]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [onClose]);

  const toggle = (image: VaultImage) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(image.path)) next.delete(image.path);
      else next.add(image.path);
      return next;
    });
  };

  const add = () => {
    const picked = (images ?? []).filter((image) => selected.has(image.path));
    const block = imageBlockRef(editor.state, blockPos);
    if (!block || picked.length === 0) return;
    const tr = appendVaultImagesToBlock(editor.state, block, picked);
    if (tr) editor.view.dispatch(tr);
    onClose();
  };

  const moveFocus = (delta: number) => {
    const elements = [...items.current.values()].filter((element) => element.isConnected);
    if (elements.length === 0) return;
    const at = elements.indexOf(document.activeElement as HTMLButtonElement);
    const next = at === -1 ? 0 : (at + delta + elements.length) % elements.length;
    elements[next]?.focus();
  };

  return (
    <div
      ref={ref}
      className="image-block-picker cover-picker"
      role="dialog"
      aria-label={t("imageBlocks.add")}
      data-testid="image-block-picker"
      contentEditable={false}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          event.preventDefault();
          moveFocus(1);
          return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          event.preventDefault();
          moveFocus(-1);
        }
      }}
    >
      <VaultImageList
        images={images}
        query={query}
        onQuery={setQuery}
        selected={selected}
        prefix="image-block-vault"
        onChoose={toggle}
        itemRef={(path, element) => {
          if (element) items.current.set(path, element);
          else items.current.delete(path);
        }}
      />
      <div className="image-block-picker-actions">
        <button type="button" className="button-primary" data-testid="image-block-add-selected" disabled={selected.size === 0} onClick={add}>
          {t("imageBlocks.addSelected")}
        </button>
        <button type="button" className="button-secondary" data-testid="image-block-upload" onClick={onUpload}>
          {t("imageBlocks.uploadFromComputer")}
        </button>
      </div>
    </div>
  );
}
